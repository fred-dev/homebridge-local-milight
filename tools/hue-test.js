#!/usr/bin/env node
// Calibration helper: send a colour straight to a zone, bypassing HomeKit.
//   node tools/hue-test.js <bridgeIp> <zone> deg <0-360>    HomeKit hue through the plugin's mapping
//   node tools/hue-test.js <bridgeIp> <zone> raw <0-255>    raw MiLight wheel byte
// Homebridge can stay running; the bridge accepts commands from both.
const { MilightController, commandsV6 } = require('node-milight-promise');
const { homekitHueToMilight, DEFAULT_HUE_CALIBRATION } = require('..');

const [ip, zoneArg, mode, valueArg] = process.argv.slice(2);
if (!ip || zoneArg === undefined || !['deg', 'raw'].includes(mode) || valueArg === undefined) {
  console.error('usage: hue-test.js <bridgeIp> <zone> deg|raw <value>');
  process.exit(1);
}
const zone = Number(zoneArg);
const value = Number(valueArg);
const byte = mode === 'raw' ? Math.round(value) & 0xFF : homekitHueToMilight(value, DEFAULT_HUE_CALIBRATION);
console.log(`zone ${zone}: ${mode} ${value} -> MiLight byte ${byte} (0x${byte.toString(16).padStart(2, '0')})`);

const light = new MilightController({ ip, type: 'v6' });
const cmds = zone === 0
  ? [commandsV6.bridge.on(), commandsV6.bridge.hue(byte)]
  : [commandsV6.fullColor.on(zone), commandsV6.fullColor.hue(zone, byte), commandsV6.fullColor.saturation(zone, 100, true)];
light.ready()
  .then(() => light.sendCommands(cmds))
  .then(() => light.close())
  .catch((err) => { console.error(err); process.exit(1); });
