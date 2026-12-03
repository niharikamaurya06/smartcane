// Wokwi build: the simulator has no Bluetooth radio, so BLE setup is skipped.
// Sensor, median filter and buzzer code is unchanged from firmware/smart_cane/smart_cane.ino.
#define WOKWI_SIM 1
/*
 * SmartCane Firmware (ESP32 - Arduino Framework)
 * ---------------------------------------------
 * Reads distance from an HC-SR04 ultrasonic sensor, filters out noise with a
 * rolling median filter, drives a local active buzzer independently of any
 * phone connection, and broadcasts readings over Bluetooth Low Energy (BLE)
 * to the SmartCane companion web app.
 *
 * Hardware pins (change BUZZER_PIN if you wire your buzzer elsewhere):
 *   - HC-SR04 TRIG : GPIO 25
 *   - HC-SR04 ECHO : GPIO 26 (USE A 1k/2k VOLTAGE DIVIDER from 5V to 3.3V!)
 *   - Active Buzzer: GPIO 27
 *
 * BLE Contract (must match /app/app.js and /docs):
 *   - Device Name        : "SmartCane"
 *   - Service UUID       : 4fafc201-1fb5-459e-8fcc-c5c9c331914b
 *   - Distance Notify    : beb5483e-36e1-4688-b7f5-ea07361b26a8 (UTF-8 int cm, "-1" = clear)
 *   - Config Read/Write  : a1e8f5b2-4c7d-4e9a-9b3f-1c2d3e4f5a6b (JSON: {"b":1,"t":150})
 */

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// ============================================================================
// 1. HARDWARE PIN CONFIGURATION
// ============================================================================
const int TRIG_PIN   = 25;
const int ECHO_PIN   = 26;
const int BUZZER_PIN = 27;  // Change this single constant if you move the buzzer pin

// Set to false if you have an active-LOW buzzer module (beeps when pin is LOW)
const bool BUZZER_ACTIVE_HIGH = true;

// ============================================================================
// 2. SENSOR & BUZZER THRESHOLD CONSTANTS
// ============================================================================
const int MIN_DISTANCE_CM = 2;
const int MAX_DISTANCE_CM = 400;

// 25,000 us timeout (~430 cm max round-trip) prevents pulseIn() from blocking 1s
const unsigned long ECHO_TIMEOUT_US = 25000UL;

// Sample ultrasonic sensor every 35 ms (allows previous echo to fade)
const unsigned long SAMPLE_INTERVAL_MS = 35UL;

// Rolling median window size for noise rejection
const int MEDIAN_WINDOW_SIZE = 5;
const int MIN_VALID_SAMPLES  = 3;  // Need at least 3 valid pings in window to report obstacle

// Distance zones (in cm)
const int DANGER_DISTANCE_CM         = 50;   // < 50 cm  : continuous alert
const int WARN_DISTANCE_CM           = 100;  // 50-99 cm : medium beep
const int DEFAULT_ALERT_THRESHOLD_CM = 150;  // 100-150  : slow beep (>150 silent)
const int MIN_THRESHOLD_CM           = 50;
const int MAX_THRESHOLD_CM           = 300;

// Non-blocking buzzer beep timings (milliseconds)
const unsigned long SLOW_ON_MS    = 100UL;
const unsigned long SLOW_OFF_MS   = 500UL;
const unsigned long MEDIUM_ON_MS  = 100UL;
const unsigned long MEDIUM_OFF_MS = 150UL;

// ============================================================================
// 3. BLE CONFIGURATION (must match companion web app)
// ============================================================================
const char* BLE_DEVICE_NAME    = "SmartCane";
const char* SERVICE_UUID       = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
const char* DISTANCE_CHAR_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
const char* CONFIG_CHAR_UUID   = "a1e8f5b2-4c7d-4e9a-9b3f-1c2d3e4f5a6b";

// Send BLE notifications ~6.6 times per second (within 5-10 Hz target)
const unsigned long BLE_NOTIFY_INTERVAL_MS   = 150UL;
const unsigned long BLE_READVERTISE_DELAY_MS = 500UL;
const unsigned long SERIAL_PRINT_INTERVAL_MS = 500UL;

// ============================================================================
// 4. GLOBAL STATE
// ============================================================================
BLEServer*         pServer       = nullptr;
BLECharacteristic* pDistanceChar = nullptr;
BLECharacteristic* pConfigChar   = nullptr;

// Shared with BLE callbacks (marked volatile for cross-task visibility)
volatile bool          deviceConnected     = false;
volatile bool          oldDeviceConnected  = false;
volatile bool          needsReadvertise    = false;
volatile bool          buzzerEnabled       = true;
volatile int           alertThresholdCm    = DEFAULT_ALERT_THRESHOLD_CM;
volatile bool          configUpdatedFlag   = false;
volatile unsigned long disconnectTimestamp = 0;

// Rolling sample buffer (-1 means out of range / timeout)
int           sampleBuffer[MEDIAN_WINDOW_SIZE];
int           sampleIndex    = 0;
bool          bufferPrimed   = false;
int           filteredDistCm = -1;  // -1 means path clear / out of range

// Timing trackers (all non-blocking via millis())
unsigned long lastSampleMs      = 0;
unsigned long lastBleNotifyMs   = 0;
unsigned long lastSerialPrintMs = 0;

// Buzzer state machine
bool          buzzerState     = false;
unsigned long buzzerToggleMs  = 0;

// ============================================================================
// 5. HELPER FUNCTIONS
// ============================================================================

// Turns the active buzzer ON or OFF respecting BUZZER_ACTIVE_HIGH
void setBuzzerOutput(bool on) {
  buzzerState = on;
  if (BUZZER_ACTIVE_HIGH) {
    digitalWrite(BUZZER_PIN, on ? HIGH : LOW);
  } else {
    digitalWrite(BUZZER_PIN, on ? LOW : HIGH);
  }
}

// Writes the current {"b":1,"t":150} config string to the BLE Config characteristic
void syncConfigCharacteristic() {
  if (pConfigChar == nullptr) return;
  char buf[24];
  int bVal = buzzerEnabled ? 1 : 0;
  int tVal = alertThresholdCm;
  int len = snprintf(buf, sizeof(buf), "{\"b\":%d,\"t\":%d}", bVal, tVal);
  if (len > 0) {
    pConfigChar->setValue((uint8_t*)buf, (size_t)len);
  }
}

// Parses simple JSON commands like {"b":0,"t":120} without external libraries
void parseConfigJson(const char* json) {
  if (json == nullptr) return;

  const char* bKey = strstr(json, "\"b\":");
  if (bKey != nullptr) {
    const char* p = bKey + 4;
    while (*p == ' ' || *p == '\t') p++;
    int parsedB = atoi(p);
    buzzerEnabled = (parsedB != 0);
  }

  const char* tKey = strstr(json, "\"t\":");
  if (tKey != nullptr) {
    const char* p = tKey + 4;
    while (*p == ' ' || *p == '\t') p++;
    int parsedT = atoi(p);
    if (parsedT < MIN_THRESHOLD_CM) parsedT = MIN_THRESHOLD_CM;
    if (parsedT > MAX_THRESHOLD_CM) parsedT = MAX_THRESHOLD_CM;
    alertThresholdCm = parsedT;
  }

  configUpdatedFlag = true;
}

// ============================================================================
// 6. BLE CALLBACKS
// ============================================================================
class CaneServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer* server) override {
    deviceConnected = true;
    needsReadvertise = false;
  }

  void onDisconnect(BLEServer* server) override {
    deviceConnected = false;
    disconnectTimestamp = millis();
    needsReadvertise = true;
  }
};

class ConfigCharCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* characteristic) override {
    // .c_str() works across both ESP32 Arduino Core 2.x (std::string) and 3.x (String)
    String raw = String(characteristic->getValue().c_str());
    if (raw.length() > 0) {
      parseConfigJson(raw.c_str());
    }
  }
};

// ============================================================================
// 7. ULTRASONIC MEASUREMENT & MEDIAN FILTER
// ============================================================================

// Triggers one ultrasonic ping and returns distance in cm, or -1 if invalid/timeout
int measureSinglePingCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);

  unsigned long durationUs = pulseIn(ECHO_PIN, HIGH, ECHO_TIMEOUT_US);
  if (durationUs == 0) {
    return -1;  // Timeout: no obstacle detected within range
  }

  // Speed of sound ~0.0343 cm/us; round-trip divided by 2 -> * 0.01715
  int distCm = (int)((durationUs * 343UL) / 20000UL);

  if (distCm < MIN_DISTANCE_CM || distCm > MAX_DISTANCE_CM) {
    return -1;
  }
  return distCm;
}

// Computes median of valid samples in sampleBuffer; returns -1 if mostly clear
int computeFilteredDistanceCm() {
  int valid[MEDIAN_WINDOW_SIZE];
  int validCount = 0;

  for (int i = 0; i < MEDIAN_WINDOW_SIZE; i++) {
    if (sampleBuffer[i] >= MIN_DISTANCE_CM && sampleBuffer[i] <= MAX_DISTANCE_CM) {
      valid[validCount++] = sampleBuffer[i];
    }
  }

  if (validCount < MIN_VALID_SAMPLES) {
    return -1;  // Not enough valid reflections -> treat as clear path
  }

  // Simple insertion sort on <= 5 elements
  for (int i = 1; i < validCount; i++) {
    int key = valid[i];
    int j = i - 1;
    while (j >= 0 && valid[j] > key) {
      valid[j + 1] = valid[j];
      j--;
    }
    valid[j + 1] = key;
  }

  return valid[validCount / 2];
}

// ============================================================================
// 8. LOCAL BUZZER LOGIC (NON-BLOCKING, RUNS EVEN WITHOUT PHONE)
// ============================================================================
void updateLocalBuzzer(unsigned long nowMs) {
  if (!buzzerEnabled) {
    if (buzzerState) setBuzzerOutput(false);
    return;
  }

  int threshold = alertThresholdCm;
  int d = filteredDistCm;

  // Out of range or beyond user threshold -> silent
  if (d < 0 || d > threshold) {
    if (buzzerState) setBuzzerOutput(false);
    return;
  }

  // Danger zone (< 50 cm): continuous tone so user stops immediately
  if (d < DANGER_DISTANCE_CM) {
    if (!buzzerState) setBuzzerOutput(true);
    return;
  }

  // Medium (50..99 cm) or Slow (100..threshold cm) pulsed beep
  unsigned long onDuration  = (d < WARN_DISTANCE_CM) ? MEDIUM_ON_MS  : SLOW_ON_MS;
  unsigned long offDuration = (d < WARN_DISTANCE_CM) ? MEDIUM_OFF_MS : SLOW_OFF_MS;
  unsigned long waitTime    = buzzerState ? onDuration : offDuration;

  if (nowMs - buzzerToggleMs >= waitTime) {
    setBuzzerOutput(!buzzerState);
    buzzerToggleMs = nowMs;
  }
}

// ============================================================================
// 9. SETUP & MAIN LOOP
// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(200);

  Serial.println();
  Serial.println("========================================");
  Serial.println("  SmartCane ESP32 Firmware Starting...  ");
  Serial.println("========================================");

  // Initialize GPIO pins
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(TRIG_PIN, LOW);
  setBuzzerOutput(false);

  // Initialize rolling sample buffer
  for (int i = 0; i < MEDIAN_WINDOW_SIZE; i++) {
    sampleBuffer[i] = -1;
  }

  // Quick startup beep (100 ms) to confirm hardware buzzer works
  setBuzzerOutput(true);
  delay(100);
  setBuzzerOutput(false);

#if !WOKWI_SIM
  // Initialize BLE
  BLEDevice::init(BLE_DEVICE_NAME);
  pServer = BLEDevice::createServer();
  pServer->setCallbacks(new CaneServerCallbacks());

  BLEService* pService = pServer->createService(SERVICE_UUID);

  // Distance characteristic: Read + Notify (sends integer string like "125" or "-1")
  pDistanceChar = pService->createCharacteristic(
    DISTANCE_CHAR_UUID,
    BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY
  );
  pDistanceChar->addDescriptor(new BLE2902());
  const char* initDist = "-1";
  pDistanceChar->setValue((uint8_t*)initDist, strlen(initDist));

  // Config characteristic: Read + Write (JSON {"b":1,"t":150})
  pConfigChar = pService->createCharacteristic(
    CONFIG_CHAR_UUID,
    BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE
  );
  pConfigChar->setCallbacks(new ConfigCharCallbacks());
  syncConfigCharacteristic();

  pService->start();

  // Configure and start BLE advertising
  BLEAdvertising* pAdvertising = BLEDevice::getAdvertising();
  pAdvertising->addServiceUUID(SERVICE_UUID);
  pAdvertising->setScanResponse(true);
  pAdvertising->setMinPreferred(0x06);
  pAdvertising->setMinPreferred(0x12);
  BLEDevice::startAdvertising();
#endif

  Serial.printf("Pins -> TRIG: %d | ECHO: %d | BUZZER: %d\n", TRIG_PIN, ECHO_PIN, BUZZER_PIN);
  Serial.printf("BLE advertising as \"%s\"\n", BLE_DEVICE_NAME);
  Serial.println("Ready. Measuring obstacles locally even if phone is disconnected.");
}

void loop() {
  unsigned long nowMs = millis();

  // 1. Sample ultrasonic sensor on schedule
  if (nowMs - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = nowMs;

    sampleBuffer[sampleIndex] = measureSinglePingCm();
    sampleIndex = (sampleIndex + 1) % MEDIAN_WINDOW_SIZE;
    if (sampleIndex == 0) {
      bufferPrimed = true;
    }

    if (bufferPrimed) {
      filteredDistCm = computeFilteredDistanceCm();
    }
  }

  // 2. Update local buzzer (non-blocking)
  updateLocalBuzzer(nowMs);

  // 3. Handle config updates received from the phone app
  if (configUpdatedFlag) {
    configUpdatedFlag = false;
    syncConfigCharacteristic();
    Serial.printf("[BLE Config] Buzzer=%s, AlertThreshold=%d cm\n",
                  buzzerEnabled ? "ON" : "OFF", alertThresholdCm);
  }

  // 4. Handle BLE connection state changes and auto re-advertising
  if (deviceConnected && !oldDeviceConnected) {
    oldDeviceConnected = true;
    Serial.println("[BLE] Phone connected.");
  }

  if (needsReadvertise && !deviceConnected &&
      (nowMs - disconnectTimestamp >= BLE_READVERTISE_DELAY_MS)) {
    needsReadvertise = false;
    oldDeviceConnected = false;
    pServer->startAdvertising();
    Serial.println("[BLE] Phone disconnected. Re-advertising...");
  }

  // 5. Notify connected phone with distance at ~6.6 Hz
  if (deviceConnected && (nowMs - lastBleNotifyMs >= BLE_NOTIFY_INTERVAL_MS)) {
    lastBleNotifyMs = nowMs;
    char distStr[8];
    int len = snprintf(distStr, sizeof(distStr), "%d", filteredDistCm);
    if (len > 0) {
      pDistanceChar->setValue((uint8_t*)distStr, (size_t)len);
      pDistanceChar->notify();
    }
  }

  // 6. Periodic Serial Monitor debug log (every 500 ms)
  if (nowMs - lastSerialPrintMs >= SERIAL_PRINT_INTERVAL_MS) {
    lastSerialPrintMs = nowMs;
    if (filteredDistCm < 0) {
      Serial.printf("[Sensor] Path clear (>%d cm) | Buzzer: %s | BLE: %s\n",
                    MAX_DISTANCE_CM,
                    buzzerEnabled ? "ON" : "MUTED",
                    deviceConnected ? "Connected" : "Advertising");
    } else {
      Serial.printf("[Sensor] Distance: %d cm | Threshold: %d cm | Buzzer: %s | BLE: %s\n",
                    filteredDistCm,
                    alertThresholdCm,
                    buzzerEnabled ? (buzzerState ? "BEEPING" : "ARMED") : "MUTED",
                    deviceConnected ? "Connected" : "Advertising");
    }
  }
}
