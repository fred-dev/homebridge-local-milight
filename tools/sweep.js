#!/usr/bin/env node
// Step zone 1 through a list of colour bytes, blinking off briefly between each,
// so a human watching can count the steps and name each colour.
const { MilightController, commandsV6 } = require('node-milight-promise');
const IP = process.argv[2] || '192.168.1.56';
const ZONE = Number(process.argv[3] || 1);
const BYTES = [250, 0, 30, 59, 80, 95, 103, 115, 130, 150, 179, 207, 230];
const light = new MilightController({ ip: IP, type: 'v6' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await light.ready();
  await light.sendCommands(commandsV6.fullColor.on(ZONE), commandsV6.fullColor.brightness(ZONE, 100));
  console.log(`Sweeping zone ${ZONE}: ${BYTES.length} steps`);
  for (let i = 0; i < BYTES.length; i++) {
    const b = BYTES[i];
    // blink delimiter
    await light.sendCommands(commandsV6.fullColor.off(ZONE));
    await sleep(350);
    await light.sendCommands(commandsV6.fullColor.on(ZONE));
    // full saturation, then the colour
    // vivid: byte 0 = max saturation on these bulbs. saturation(zone,100,true) => 0x64-100 = 0
    await light.sendCommands(
      commandsV6.fullColor.hue(ZONE, b),
      commandsV6.fullColor.saturation(ZONE, 100, true)
    );
    console.log(`step ${String(i + 1).padStart(2)}: byte ${b} (0x${b.toString(16).padStart(2, '0')})`);
    await sleep(3200);
  }
  await light.close();
})().catch((e) => { console.error(e); process.exit(1); });
