# SmartCane circuit in Wokwi

Simulate the cane hardware at [wokwi.com](https://wokwi.com/projects/new/esp32):

1. Open a new ESP32 project.
2. Replace `diagram.json` with [diagram.json](diagram.json) and `sketch.ino` with [sketch.ino](sketch.ino).
3. Press Start, click the HC-SR04 and move its distance slider. The serial monitor prints the filtered distance and the buzzer state.

`sketch.ino` is `firmware/smart_cane/smart_cane.ino` with Bluetooth setup switched off (`WOKWI_SIM`), because Wokwi does not simulate the ESP32 Bluetooth radio; with it on, the BLE controller trips the watchdog and the board reboots. Flash the real firmware, not this file, to hardware.
