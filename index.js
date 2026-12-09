const fs = require('fs');
const path = require('path');
const { MilightController, commandsV6 } = require('node-milight-promise');

// HomeKit sends Hue as a float 0-360 (HSV degrees, red = 0) and Saturation as 0-100.
// The v6 iBox takes a single byte 0-255 on its own colour wheel, which is NOT a linear
// rescale of the HSV circle and is badly skewed on these bulbs: green occupies only a
// narrow band (~0x50-0x5f) and everything from ~0x67 up already reads as blue.
// Anchors: [HSV degrees, MiLight v6 byte], MEASURED by eye by sweeping the actual bulb
// (tools/sweep.js) at full saturation and naming each colour. NOTE: the official MiLight
// app's own "green" preset (byte 0x67) looks blue on this hardware, so the app values are
// NOT used - these are the observed colours. Override per platform/zone with `hueCalibration`.
const DEFAULT_HUE_CALIBRATION = [
  [0, 0x00],   // red    (byte 0x00/0xFA = reddest the bulb reaches, a touch pink)
  [30, 0x1E],  // orange (byte 0x1E = 30)
  [60, 0x30],  // yellow (weak; sits just before green)
  [90, 0x4E],  // yellow-green
  [120, 0x58], // green  (byte ~0x50-0x5F = the strong green band)
  [150, 0x62], // green, edge
  [180, 0x6C], // cyan edge -> starts going blue (no true cyan on this hardware)
  [240, 0xB3], // blue   (byte 0xB3 = 179, the saturated blue)
  [300, 0xD2], // magenta/purple (byte ~0xCF-0xE6 = pinky purple)
  [360, 0x100] // red again (wraps to 0)
];

const WHITE_SATURATION_THRESHOLD = 10;
const COLOR_SEND_DELAY_MS = 60; // Home sends Hue and Saturation back to back: send them as one update

const controllers = {};

function getController(ip) {
  if (!controllers[ip]) {
    controllers[ip] = new MilightController({ ip, type: 'v6' });
  }
  return controllers[ip];
}

function sendWithRetry(controller, log, name, commands, retries = 3) {
  let attempt = 0;
  function tryOnce() {
    attempt++;
    return controller.ready()
      .then(() => controller.sendCommands(commands))
      .catch((err) => {
        if (attempt < retries) {
          log.warn(`[${name}] command failed (attempt ${attempt}/${retries}): ${err}. Retrying...`);
          return tryOnce();
        }
        throw err;
      });
  }
  return tryOnce();
}

function normaliseCalibration(table) {
  if (!Array.isArray(table) || table.length < 2) return DEFAULT_HUE_CALIBRATION;
  const pts = table
    .map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.hue), Number(p.milight)]))
    .filter(([h, m]) => Number.isFinite(h) && Number.isFinite(m))
    .sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return DEFAULT_HUE_CALIBRATION;
  // Make sure the table spans the whole circle so every hue interpolates.
  if (pts[0][0] > 0) pts.unshift([pts[pts.length - 1][0] - 360, pts[pts.length - 1][1] - 256]);
  if (pts[pts.length - 1][0] < 360) pts.push([pts[0][0] + 360, pts[0][1] + 256]);
  return pts;
}

// HomeKit hue (0-360 float) -> MiLight wheel byte (0-255 int).
function homekitHueToMilight(hue, calibration, offsetDegrees = 0) {
  const h = (((Number(hue) + offsetDegrees) % 360) + 360) % 360;
  for (let i = 0; i < calibration.length - 1; i++) {
    const [h0, m0] = calibration[i];
    const [h1, m1] = calibration[i + 1];
    if (h >= h0 && h <= h1) {
      const t = h1 === h0 ? 0 : (h - h0) / (h1 - h0);
      return ((Math.round(m0 + t * (m1 - m0)) % 256) + 256) % 256;
    }
  }
  return Math.round((h / 360) * 255);
}

// Last state per zone, kept on disk so HomeKit shows the real colour after a restart/reboot.
function StateStore(file, log) {
  this.file = file;
  this.log = log;
  this.data = {};
  this.timer = null;
  try {
    this.data = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Could not read ${file}: ${err.message}`);
  }
}

StateStore.prototype.get = function (key) {
  return this.data[key];
};

StateStore.prototype.set = function (key, value) {
  this.data[key] = value;
  clearTimeout(this.timer);
  this.timer = setTimeout(() => {
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log.warn(`Could not save ${this.file}: ${err.message}`);
    }
  }, 500);
};

function MiLightAccessory(log, api, bridgeIp, zoneConfig, platformConfig, store) {
  this.log = log;
  this.api = api;
  this.name = zoneConfig.name;
  this.zone = zoneConfig.zone;
  this.isBridgeLight = this.zone === 0;
  this.controller = getController(bridgeIp);
  this.store = store;
  this.storeKey = `${bridgeIp}#${this.zone}`;
  this.calibration = normaliseCalibration(zoneConfig.hueCalibration || platformConfig.hueCalibration);
  this.hueOffset = Number(zoneConfig.hueOffset) || 0;
  this.colorTimer = null;

  const saved = store.get(this.storeKey) || {};
  this.state = Object.assign({ on: false, brightness: 100, hue: 0, saturation: 100 }, saved);
  if (zoneConfig.forceOffOnStartup) this.state.on = false;

  const { Service, Characteristic } = api.hap;
  this.service = new Service.Lightbulb(this.name);

  this.service.getCharacteristic(Characteristic.On)
    .onGet(() => this.state.on)
    .onSet((value) => {
      this.setState({ on: !!value });
      const cmd = this.isBridgeLight
        ? (value ? commandsV6.bridge.on() : commandsV6.bridge.off())
        : (value ? commandsV6.fullColor.on(this.zone) : commandsV6.fullColor.off(this.zone));
      this.send(cmd, 'on/off');
    });

  this.service.getCharacteristic(Characteristic.Brightness)
    .onGet(() => this.state.brightness)
    .onSet((value) => {
      this.setState({ brightness: value });
      const cmd = this.isBridgeLight
        ? commandsV6.bridge.brightness(value)
        : commandsV6.fullColor.brightness(this.zone, value);
      this.send(cmd, 'brightness');
    });

  this.service.getCharacteristic(Characteristic.Hue)
    .onGet(() => this.state.hue)
    .onSet((value) => {
      this.setState({ hue: value });
      this.scheduleColor();
    });

  this.service.getCharacteristic(Characteristic.Saturation)
    .onGet(() => this.state.saturation)
    .onSet((value) => {
      this.setState({ saturation: value });
      this.scheduleColor();
    });

  this.informationService = new Service.AccessoryInformation()
    .setCharacteristic(Characteristic.Manufacturer, 'MiLight')
    .setCharacteristic(Characteristic.Model, this.isBridgeLight ? 'iBox v6 (Wifi Box light)' : 'iBox v6')
    .setCharacteristic(Characteristic.SerialNumber, `milight-zone-${this.zone}`);

  if (zoneConfig.forceOffOnStartup) {
    this.log.info(`[${this.name}] forceOffOnStartup enabled - sending off command.`);
    const offCmd = this.isBridgeLight ? commandsV6.bridge.off() : commandsV6.fullColor.off(this.zone);
    sendWithRetry(this.controller, this.log, this.name, offCmd)
      .then(() => this.log.info(`[${this.name}] startup off command confirmed.`))
      .catch((err) => this.log.error(`[${this.name}] startup off error: ${err}`));
  }
}

MiLightAccessory.prototype.setState = function (patch) {
  Object.assign(this.state, patch);
  this.store.set(this.storeKey, this.state);
};

MiLightAccessory.prototype.send = function (cmd, what) {
  sendWithRetry(this.controller, this.log, this.name, cmd)
    .catch((err) => this.log.error(`[${this.name}] ${what} error: ${err}`));
};

MiLightAccessory.prototype.scheduleColor = function () {
  clearTimeout(this.colorTimer);
  this.colorTimer = setTimeout(() => this.applyColor(), COLOR_SEND_DELAY_MS);
};

MiLightAccessory.prototype.applyColor = function () {
  const { hue, saturation } = this.state;
  if (saturation < WHITE_SATURATION_THRESHOLD) {
    this.log.debug(`[${this.name}] saturation ${saturation} -> white mode`);
    this.send(this.isBridgeLight ? commandsV6.bridge.whiteMode() : commandsV6.fullColor.whiteMode(this.zone), 'white mode');
    return;
  }
  const milightHue = homekitHueToMilight(hue, this.calibration, this.hueOffset);
  this.log.debug(`[${this.name}] hue ${hue} sat ${saturation} -> milight hue ${milightHue}`);
  if (this.isBridgeLight) {
    // The bridge's own LED has no saturation control.
    this.send(commandsV6.bridge.hue(milightHue), 'hue');
  } else {
    // The hue command also takes the bulb out of white mode. invertValue=true: 100 = fully saturated.
    this.send([
      commandsV6.fullColor.hue(this.zone, milightHue),
      commandsV6.fullColor.saturation(this.zone, Math.round(saturation), true)
    ], 'colour');
  }
};

MiLightAccessory.prototype.getServices = function () {
  return [this.informationService, this.service];
};

function MiLightPlatform(log, config, api) {
  this.log = log;
  this.config = config || {};
  this.api = api;
}

MiLightPlatform.prototype.accessories = function (callback) {
  const bridgeIp = this.config.bridgeIp;
  const zoneConfigs = this.config.zones || [];
  const store = new StateStore(path.join(this.api.user.storagePath(), 'milight-local-state.json'), this.log);
  const accessories = zoneConfigs.map(
    (zoneConfig) => new MiLightAccessory(this.log, this.api, bridgeIp, zoneConfig, this.config, store)
  );

  callback(accessories);
};

module.exports = (api) => {
  api.registerPlatform('homebridge-local-milight', 'LocalMilight', MiLightPlatform);
};

module.exports.homekitHueToMilight = homekitHueToMilight;
module.exports.normaliseCalibration = normaliseCalibration;
module.exports.DEFAULT_HUE_CALIBRATION = DEFAULT_HUE_CALIBRATION;
