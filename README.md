# SmartCane — IoT Obstacle-Detection Walking Cane & Companion PWA

SmartCane is an end-to-end assistive IoT project for visually impaired users. An **ESP32** reads distance from an **HC-SR04 ultrasonic sensor**, filters noise, and drives a **local active buzzer** completely independently of any phone. When paired over **Bluetooth Low Energy (BLE)**, a **Progressive Web App (PWA)** adds live distance readouts, spoken voice alerts, settings sync, and an honest left/right **Scan Mode**.

> **Important Safety Disclaimer:** SmartCane **supplements** and does **not replace** a traditional white cane or guide dog. Ultrasonic sensors have physical limitations (~2–400 cm range, and may miss drop-offs, stairs, thin poles/wires, angled walls, or soft sound-absorbing surfaces like curtains or clothing). Always use primary mobility tools alongside electronic aids.

---

## Project Structure

```text
smartcane/
├── firmware/
│   └── smart_cane/
│       └── smart_cane.ino      # ESP32 Arduino firmware (sensor, buzzer, BLE)
├── app/
│   ├── index.html              # PathMate-styled accessible PWA UI
│   ├── styles.css              # PathMate light/dark high-contrast tokens
│   ├── core.js                 # Shared BLE, speech spam control, scan & vision helpers
│   ├── vision.js               # Mobile camera & TensorFlow.js object detector
│   ├── app.js                  # Web Bluetooth, Web Speech API & UI controller
│   ├── manifest.json           # PWA install manifest
│   ├── sw.js                   # Offline service worker
│   └── icons/                  # App icons (SVG + 192px/512px PNG)
├── ml/
│   ├── smartcane_yolov8_kaggle.ipynb # Kaggle notebook: train, export & check best.onnx
│   └── train_kaggle_yolov8.py  # Same pipeline as a plain script (exports ONNX)
├── tests/
│   └── core.test.js            # Automated Node.js unit tests for app/core.js
├── docs/
│   ├── WIRING.md               # Step-by-step wiring guide & voltage divider math
│   └── wiring-diagram.svg      # Visual breadboard wiring diagram
└── README.md
```

---

## Shared Hardware & BLE Specification

All components use these exact constants:

| Item | Value |
|---|---|
| Ultrasonic `TRIG` | `GPIO 25` |
| Ultrasonic `ECHO` | `GPIO 26` *(via 1 kΩ / 2 kΩ voltage divider)* |
| Active Buzzer | `GPIO 27` (`BUZZER_PIN` constant in firmware) |
| BLE Device Name | `SmartCane` |
| BLE Service UUID | `4fafc201-1fb5-459e-8fcc-c5c9c331914b` |
| Distance Characteristic (Read + Notify) | `beb5483e-36e1-4688-b7f5-ea07361b26a8` — UTF-8 integer cm string (e.g. `"125"`, or `"-1"` when clear) |
| Config Characteristic (Read + Write) | `a1e8f5b2-4c7d-4e9a-9b3f-1c2d3e4f5a6b` — Compact JSON `{"b":1,"t":150}` (`b`: buzzer 0/1, `t`: threshold cm 50–300) |

---

## Step 1: Wire the Hardware

Follow the complete breadboard guide and voltage-divider instructions in [docs/WIRING.md](docs/WIRING.md).

**Critical reminder:** A standard 5V HC-SR04 outputs **5V** on `ECHO`, which can damage a 3.3V ESP32 pin. Always use the **1 kΩ + 2 kΩ voltage divider** on `ECHO` (or use a 3.3V-compatible `HC-SR04P` / `RCWL-1601` powered from `3V3`).

---

## Step 2: Install Arduino IDE & Flash the Firmware

No external third-party libraries are required — everything uses built-in ESP32 libraries (`BLEDevice.h`, `BLEServer.h`, `BLE2902.h`).

1. **Install Arduino IDE (v2.x):** Download from [arduino.cc](https://www.arduino.cc/en/software).
2. **Add ESP32 Board Support:**
   - Open Arduino IDE → **File → Preferences**.
   - In **Additional boards manager URLs**, add:
     ```text
     https://espressif.github.io/arduino-esp32/package_esp32_index.json
     ```
   - Open **Tools → Board → Boards Manager**, search for **esp32** (by Espressif Systems), and click **Install**.
3. **Open the Sketch:**
   - Open `firmware/smart_cane/smart_cane.ino`.
   - *(Optional)* If you connected your buzzer to a different GPIO, edit `const int BUZZER_PIN = 27;` at the top of the file.
4. **Select Board & Port:**
   - **Tools → Board → esp32 → ESP32 Dev Module** (or your exact ESP32 board).
   - **Tools → Port** → select the USB COM/tty port for your ESP32.
5. **Upload:**
   - Click **Upload** (arrow icon). *(If it hangs on `Connecting...`, hold the `BOOT` button on the ESP32 until uploading begins.)*
6. **Verify via Serial Monitor:**
   - Open **Tools → Serial Monitor** and set baud rate to **115200**.
   - You should hear a short 100 ms startup beep and see `[Sensor] Distance: ...` or `Path clear` logs every 500 ms.

---

## Step 3: Serve the Companion App Over HTTPS

Web Bluetooth only works in **secure contexts** (`https://` or `http://localhost`). Opening `index.html` via `file://` will **not** work for BLE.

### Option A: Local Testing on Your Computer (`localhost`)
Run a static server inside the `app/` folder using Node.js:

```bash
npx serve app
```

Then open the `http://localhost:3000` URL shown in your terminal using **Google Chrome** or **Microsoft Edge**.

> **Testing on an Android phone over USB?** In Chrome Desktop, open `chrome://inspect/#devices`, enable USB debugging on your Android phone, and forward port `3000` to `localhost:3000` on your phone!

### Option B: Deploy Free Over HTTPS on GitHub Pages (Recommended for Phone Use)
This repository includes a GitHub Actions workflow (`.github/workflows/deploy-pages.yml`) that deploys the `app/` folder automatically on every push to `main`:

1. Push this repository to GitHub (`main` branch).
2. On GitHub, open **Repository Settings → Pages**.
3. Under **Build and deployment → Source**, select **GitHub Actions**.
4. Open your live URL (`https://niharikamaurya06.github.io/smartcane/`) in **Chrome on Android**, then tap the browser menu → **Install app** (or **Add to Home screen**) to install it as a standalone PWA.

---

## Browser Compatibility & iPhone (iOS) Note

- **Works:** Google Chrome & Microsoft Edge on **Android**, **Windows**, **macOS**, and **Linux** (over `https://` or `localhost`).
- **Does NOT work for BLE:** **iOS Safari** (and all browsers on iPhone/iPad that use Apple WebKit) does **not** support the Web Bluetooth API.
  - *Workaround for quick iOS testing:* Third-party iOS browsers like **Bluefy** add a Web Bluetooth bridge.
  - *Recommended iOS production path:* Wrap the same BLE UUIDs (`SERVICE_UUID`, `DISTANCE_CHAR_UUID`, `CONFIG_CHAR_UUID`) in a native cross-platform app using **Flutter** (`flutter_blue_plus` + `flutter_tts`) or **React Native** (`react-native-ble-plx` + `expo-speech`).

---

## Step 4: Pairing & Using the App

1. Power on the ESP32.
2. In Chrome, tap **Connect cane**.
3. Select **SmartCane** from the Bluetooth popup and tap **Pair**.
4. You should hear *"SmartCane connected"* and see live distances updating ~6–7 times per second.
5. Open the **Scan** tab when you want directional clearance comparison by sweeping left then right.
6. Open the **Camera** tab and tap **Start camera** to run live mobile object detection (fuses detected object + left/center/right position + ultrasonic distance when connected).

---

## Step 5: Using the Kaggle Dataset (`samuelayman/object-detection`)

A Kaggle dataset contains labeled training images, not a pre-trained browser model. So the app works out-of-the-box with **TensorFlow.js COCO-SSD (80 everyday classes)**, and automatically upgrades to your **custom 35-class assistive model** once trained and exported:

1. Easiest: upload [ml/smartcane_yolov8_kaggle.ipynb](ml/smartcane_yolov8_kaggle.ipynb) to Kaggle (*Create → Notebook → File → Import Notebook*), turn on **GPU T4** and **Internet**, and **Run All**. It trains, exports, checks the ONNX model and gives you `smartcane_model.zip`. Or run the plain script in a Kaggle Notebook or Google Colab:
   ```bash
   pip install -q ultralytics
   python -u ml/train_kaggle_yolov8.py
   ```
2. The script trains `yolov8n.pt` on `samuelayman/object-detection` and writes `best.onnx` and `labels.json` into `app/models/custom/`.
3. Copy those two files into `app/models/custom/` in this repo and redeploy. `app/vision.js` finds `best.onnx` automatically and switches to your 35-class detector, running on **WebGPU** where the phone supports it and **WASM** otherwise.

### Offline use

The first time you tap **Start camera** while online, the service worker saves the detector runtime and model weights in a dedicated cache. After that, camera detection keeps working with no internet connection. When you deploy a new `best.onnx`, the app keeps using the cached model and checks for a newer one in the background, so the new model is used from the next camera start.

---

## End-to-End Verification Checklist

Run through each check to confirm the full system works end to end:

- [ ] **1. Automated Unit Tests:** Run `node tests/core.test.js` and verify all tests pass.
- [ ] **2. Power & Startup Beep:** Plug in ESP32; confirm a 100 ms startup beep plays.
- [ ] **3. Serial Monitor Output:** Open Serial Monitor at `115200` baud; point the sensor at a wall at ~80 cm and verify readings stabilize around `78–82 cm` (no wild `0 cm` spikes).
- [ ] **4. Local Buzzer Independence (No Phone):** Without connecting any phone:
  - Hold hand > 150 cm away → buzzer silent.
  - Hold hand at ~120 cm → slow beep.
  - Hold hand at ~75 cm → medium beep.
  - Hold hand < 50 cm → continuous alarm tone.
- [ ] **5. BLE Pairing:** Open the PWA via `localhost` or `https://`, tap **Connect SmartCane**, and verify status pill changes to **Connected**.
- [ ] **6. Live Distance & Speech Spam Control:** Move a flat board toward and away from the sensor:
  - Verify live cm/feet and proximity bar update smoothly.
  - Verify speech cancels stale phrases immediately when entering `< 50 cm` (*"Obstacle very close, stop"*).
  - Verify moving out of range announces *"Path clear"* once without repeating endlessly.
- [ ] **7. App-to-Cane Config Sync:**
  - Toggle **Cane Buzzer** OFF in the app → verify the physical buzzer stops even when an obstacle is < 50 cm, and Serial Monitor prints `[BLE Config] Buzzer=OFF`.
  - Adjust **Alert Threshold** slider (e.g. `100 cm`) → verify buzzer stays silent at `120 cm` and Serial Monitor prints `AlertThreshold=100 cm`.
- [ ] **8. Honest Scan Mode:** Tap **Scan Path (Left / Right)**, point sensor at an obstacle during the LEFT prompt and open space during the RIGHT prompt → verify the app speaks *"Right looks clearer, turn right to avoid the obstacle."*
- [ ] **9. Disconnect & Auto-Reconnect:** Unplug ESP32 → verify the app speaks *"Cane disconnected"* and enters **Reconnecting...** mode. Plug ESP32 back in → verify ESP32 re-advertises and the app automatically reconnects.

---

## Honest Limitations

- **Range:** Effective range is roughly **2 cm to 400 cm** (~0.1 ft to 13 ft). Closer than 2 cm can read inaccurately.
- **Missed Obstacles:** Narrow objects (chair legs, cables), low curbs, downward stairs/drop-offs, and heavily angled surfaces (sound bounces away instead of back to the sensor) may not be detected reliably.
- **Soft Materials:** Thick curtains, plush coats, or foam absorb ultrasonic waves and reduce detection range.
- **Single Sensor Field of View:** One HC-SR04 only measures straight ahead in a ~15° cone, which is why direction advice requires sweeping via **Scan Mode**.
