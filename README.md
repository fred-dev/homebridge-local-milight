# homebridge-local-milight

Minimal local Homebridge platform plugin for a MiLight/LimitlessLED v6 WiFi bridge (iBox), talking to it
directly over UDP via [node-milight-promise](https://github.com/mwittig/node-milight-promise). Written
because no maintained Homebridge plugin exists for the real v6 bridge protocol (as opposed to the
ESP8266-based "Milight Hub").

Each configured zone becomes a HomeKit Lightbulb accessory (On/Off, Brightness, Hue, Saturation;
Saturation below 10 switches the zone to white mode). Zone `0` is the bridge's own built-in light
("Wifi Box"), which uses a different command set internally (`commandsV6.bridge.*` instead of
`commandsV6.fullColor.*`) - handled automatically.

## Install

```bash
npm install
sudo npm install -g .
```

Install from a path that survives reboots and OS upgrades - not `/tmp`. (On the Pi it lives in
`/opt/homebridge-local-milight`, symlinked into the global `node_modules`, so editing it there and
restarting Homebridge is enough.)

## Config

Add to Homebridge's `config.json`:

```json
{
  "platform": "LocalMilight",
  "name": "MiLight",
  "bridgeIp": "192.168.1.56",
  "zones": [
    { "name": "MiLight Bridge Light", "zone": 0, "forceOffOnStartup": true },
    { "name": "MiLight Zone 1", "zone": 1 },
    { "name": "MiLight Zone 2", "zone": 2 },
    { "name": "MiLight Zone 3", "zone": 3 },
    { "name": "MiLight Zone 4", "zone": 4 }
  ]
}
```

- `bridgeIp`: the MiLight iBox's IP address.
- `zones`: one entry per zone. `zone: 0` is the bridge's own light.
- `forceOffOnStartup` (optional, per zone): sends an off command every time Homebridge starts, so that
  zone resets to off after a power loss instead of resuming whatever state it was last left in.
- `hueOffset` (optional, per zone, degrees): rotates that zone's colour wheel, for fine-tuning.
- `hueCalibration` (optional, platform-wide or per zone): `[[hsvDegrees, milightByte], ...]` anchors
  replacing the default table (see below).

Commands retry up to 3 times on UDP timeout, since the MiLight v6 protocol's flow control occasionally
drops packets over WiFi.

## Colour mapping

HomeKit sends Hue as 0-360 degrees (float, red = 0) and Saturation as 0-100. The v6 iBox wants a single
byte 0-255 on its own colour wheel, which is not a linear rescale of the HSV circle - and on these bulbs
it is badly skewed: the usable green band is narrow (roughly byte 0x50-0x5F) and everything from about
0x67 upwards already reads as blue, so a linear map (or even the vendor's reference table) pushes HomeKit
greens into blue. The default `DEFAULT_HUE_CALIBRATION` anchors were measured by eye by sweeping the real
bulb (`tools/sweep.js`) at full saturation and naming each colour, then the plugin interpolates between
them. Saturation is sent to full-colour bulbs - byte 0x00 is fully saturated and 0x64 is white, so the
plugin inverts HomeKit's 0-100 (`invertValue`); the bridge LED has no saturation control. The Home app
sends Hue and Saturation back to back; they are sent to the bulb as one update.

Note the hardware's limits: there is no true cyan (green goes straight to blue), and the reddest byte
still looks slightly pink because the RGB+white bulbs mix in some white at full saturation. In the Home
app's large colour grid, the far-left/right edges (pure red) are not draggable - that is the Home app's
own UI; reach red via a preset or by setting hue to 0.

To recalibrate for different bulbs: sweep the bulb, name each step, and edit the anchors (or set
`hueCalibration` in config.json). `tools/sweep.js` steps a zone through a list of bytes, blinking between
each; `tools/hue-test.js` sends one colour at a time:

```bash
node tools/sweep.js 192.168.1.56 1               # step zone 1 through the byte list, name each step
node tools/hue-test.js 192.168.1.56 1 deg 240    # what the plugin sends for HomeKit blue
node tools/hue-test.js 192.168.1.56 1 raw 179    # try a raw wheel byte
```

## State

The last On/Brightness/Hue/Saturation of each zone is saved to `milight-local-state.json` in the
Homebridge storage directory, so the Home app shows the light's actual colour after a Homebridge restart
or a reboot instead of resetting to red.
