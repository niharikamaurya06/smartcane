'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Core = require('../app/core.js');

const ROOT = path.resolve(__dirname, '..');

test('Cross-file consistency: UUIDs, device name, and pin numbers match across firmware, app, and docs', () => {
  const firmware = fs.readFileSync(path.join(ROOT, 'firmware/smart_cane/smart_cane.ino'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const wiring = fs.readFileSync(path.join(ROOT, 'docs/WIRING.md'), 'utf8');

  for (const [label, value] of [
    ['BLE_DEVICE_NAME', Core.BLE_DEVICE_NAME],
    ['SERVICE_UUID', Core.SERVICE_UUID],
    ['DISTANCE_CHAR_UUID', Core.DISTANCE_CHAR_UUID],
    ['CONFIG_CHAR_UUID', Core.CONFIG_CHAR_UUID]
  ]) {
    assert.ok(firmware.includes(value), `Firmware missing ${label}: ${value}`);
    assert.ok(readme.includes(value), `README missing ${label}: ${value}`);
  }

  for (const pinDecl of ['TRIG_PIN   = 25', 'ECHO_PIN   = 26', 'BUZZER_PIN = 27']) {
    assert.ok(firmware.includes(pinDecl), `Firmware missing ${pinDecl}`);
  }
  for (const pinText of ['GPIO 25', 'GPIO 26', 'GPIO 27']) {
    assert.ok(wiring.includes(pinText), `WIRING.md missing ${pinText}`);
    assert.ok(readme.includes(pinText), `README.md missing ${pinText}`);
  }
});

test('Payload parsing and config encoding fit safely within 20-byte BLE MTU', () => {
  assert.equal(Core.parseDistancePayload('125'), 125);
  assert.equal(Core.parseDistancePayload(' -1\n'), -1);
  assert.equal(Core.parseDistancePayload('0'), 0);
  assert.equal(Core.parseDistancePayload('abc'), null);
  assert.equal(Core.parseDistancePayload(''), null);

  const encoded = Core.encodeConfigPayload(false, 999);
  assert.ok(Buffer.byteLength(encoded, 'utf8') <= 20, `Config payload too large: ${encoded}`);
  assert.deepEqual(Core.parseConfigPayload(encoded), {
    buzzerEnabled: false,
    thresholdCm: 300
  });

  const encodedLow = Core.encodeConfigPayload(true, 10);
  assert.deepEqual(Core.parseConfigPayload(encodedLow), {
    buzzerEnabled: true,
    thresholdCm: 50
  });
});

test('Distance conversion, formatting, and zone classification', () => {
  assert.equal(Core.formatFeetForSpeech(30), '1 foot');
  assert.equal(Core.formatFeetForSpeech(122), '4 feet');
  assert.equal(Core.classifyDistance(-1, 150), 'clear');
  assert.equal(Core.classifyDistance(151, 150), 'clear');
  assert.equal(Core.classifyDistance(150, 150), 'caution');
  assert.equal(Core.classifyDistance(99, 150), 'warn');
  assert.equal(Core.classifyDistance(49, 150), 'danger');

  const displayFt = Core.formatDistanceDisplay(122, 'feet');
  assert.equal(displayFt.primary, '4.0 ft');
  assert.equal(displayFt.secondary, '122 cm');

  const displayClear = Core.formatDistanceDisplay(-1, 'cm');
  assert.equal(displayClear.primary, 'Clear');
});

test('Speech spam control: prevents chatter, escalates immediately, speaks Path clear once', () => {
  const state = Core.createSpeechState();
  const settings = { voiceEnabled: true, units: 'feet', thresholdCm: 150 };

  // Initially clear -> stay silent
  let d = Core.decideSpeechAlert(state, -1, settings, 1000);
  assert.equal(d.speak, false);

  // Obstacle appears at 122 cm (~4 ft) -> speaks immediately
  d = Core.decideSpeechAlert(state, 122, settings, 2000);
  assert.equal(d.speak, true);
  assert.equal(d.phrase, 'Obstacle detected 4 feet in front');

  // Same zone 500ms later -> suppressed (spam control)
  d = Core.decideSpeechAlert(state, 118, settings, 2500);
  assert.equal(d.speak, false);

  // Sudden jump to <50 cm -> immediate escalation with cancelPrevious
  d = Core.decideSpeechAlert(state, 35, settings, 2700);
  assert.equal(d.speak, true);
  assert.equal(d.cancelPrevious, true);
  assert.equal(d.phrase, 'Obstacle very close, stop');

  // Still in danger after 1s -> suppressed until 3s cooldown
  d = Core.decideSpeechAlert(state, 32, settings, 3700);
  assert.equal(d.speak, false);

  // After 3s cooldown in danger -> repeats
  d = Core.decideSpeechAlert(state, 32, settings, 5800);
  assert.equal(d.speak, true);
  assert.equal(d.phrase, 'Obstacle very close, stop');

  // Path clears -> speaks "Path clear" once
  d = Core.decideSpeechAlert(state, -1, settings, 6700);
  assert.equal(d.speak, true);
  assert.equal(d.phrase, 'Path clear');

  // Still clear -> silent
  d = Core.decideSpeechAlert(state, -1, settings, 12000);
  assert.equal(d.speak, false);
});

test('Scan Mode compares left vs right honestly', () => {
  const leftClearer = Core.evaluateScan([220, 240, -1], [70, 80, 75]);
  assert.equal(leftClearer.recommendation, 'left');
  assert.match(leftClearer.phrase, /Left looks clearer/);

  const rightClearer = Core.evaluateScan([60, 65], [180, 200]);
  assert.equal(rightClearer.recommendation, 'right');
  assert.match(rightClearer.phrase, /Right looks clearer/);

  const bothBlocked = Core.evaluateScan([30, 35], [40, 25]);
  assert.equal(bothBlocked.recommendation, 'blocked');
  assert.match(bothBlocked.phrase, /Both sides look blocked/);

  const bothClear = Core.evaluateScan([-1, 360], [-1, -1]);
  assert.equal(bothClear.recommendation, 'both-clear');

  const empty = Core.evaluateScan([], [100]);
  assert.equal(empty.recommendation, 'error');
});

test('YOLOv8 TF.js decoder & NMS extract and deduplicate boxes accurately', () => {
  // 2 classes (['stairs', 'path_hole']), 3 anchors -> shape [1, 6, 3] flattened
  const numClasses = 2;
  const numAnchors = 3;
  const flat = new Float32Array(6 * 3);

  // Anchor 0: stairs at center (320, 320), size (160, 160), conf 0.85
  flat[0 * 3 + 0] = 320;
  flat[1 * 3 + 0] = 320;
  flat[2 * 3 + 0] = 160;
  flat[3 * 3 + 0] = 160;
  flat[4 * 3 + 0] = 0.85;
  flat[5 * 3 + 0] = 0.05;

  // Anchor 1: duplicate overlapping stairs box with lower conf 0.60 (should be suppressed by NMS)
  flat[0 * 3 + 1] = 325;
  flat[1 * 3 + 1] = 318;
  flat[2 * 3 + 1] = 155;
  flat[3 * 3 + 1] = 160;
  flat[4 * 3 + 1] = 0.60;
  flat[5 * 3 + 1] = 0.02;

  // Anchor 2: path_hole on the left (100, 400), size (80, 60), conf 0.72
  flat[0 * 3 + 2] = 100;
  flat[1 * 3 + 2] = 400;
  flat[2 * 3 + 2] = 80;
  flat[3 * 3 + 2] = 60;
  flat[4 * 3 + 2] = 0.05;
  flat[5 * 3 + 2] = 0.72;

  const dets = Core.decodeYoloV8Output(flat, numClasses, numAnchors, ['stairs', 'path_hole'], {
    confThreshold: 0.4,
    inputSize: 640
  });

  assert.equal(dets.length, 2);
  assert.equal(dets[0].label, 'Stairs');
  assert.ok(Math.abs(dets[0].bbox[0] - 0.375) < 1e-4);
  assert.equal(dets[1].label, 'Path hole');
  assert.equal(Core.getHorizontalZone((dets[1].bbox[0] + dets[1].bbox[2]) / 2), 'on your left');
});

test('Vision speech fusion combines ultrasonic distance and respects spam control & danger priority', () => {
  const vState = Core.createVisionSpeechState();
  const centerDet = [{ label: 'Chair', score: 0.88, bbox: [0.4, 0.3, 0.6, 0.8] }];

  // 1. Center object + ultrasonic at 122 cm (~4 ft) -> combined phrase
  let res = Core.decideVisionSpeech(vState, centerDet, {
    voiceEnabled: true,
    latestDistanceCm: 122,
    units: 'feet',
    thresholdCm: 150
  }, 5000);
  assert.equal(res.speak, true);
  assert.equal(res.phrase, 'Chair 4 feet in front');

  // 2. Same object & zone within 4.5s -> suppressed
  res = Core.decideVisionSpeech(vState, centerDet, {
    voiceEnabled: true,
    latestDistanceCm: 120,
    units: 'feet',
    thresholdCm: 150
  }, 7000);
  assert.equal(res.speak, false);

  // 3. Urgent ultrasonic danger (<50 cm) -> camera speech yields to ultrasonic danger alert
  const leftDet = [{ label: 'Person', score: 0.92, bbox: [0.05, 0.2, 0.25, 0.9] }];
  res = Core.decideVisionSpeech(vState, leftDet, {
    voiceEnabled: true,
    latestDistanceCm: 35,
    units: 'feet',
    thresholdCm: 150
  }, 12000);
  assert.equal(res.speak, false);

  // 4. Safe ultrasonic range + left object -> speaks direction
  res = Core.decideVisionSpeech(vState, leftDet, {
    voiceEnabled: true,
    latestDistanceCm: -1,
    units: 'feet',
    thresholdCm: 150
  }, 12500);
  assert.equal(res.speak, true);
  assert.equal(res.phrase, 'Person on your left');
});

test('rgbaToNchwFloat32 converts RGBA pixels into normalized NCHW planes for ONNX', () => {
  // 2x1 image: pixel 0 = (255, 0, 128, 255), pixel 1 = (0, 255, 64, 255)
  const rgba = new Uint8ClampedArray([255, 0, 128, 255, 0, 255, 64, 255]);
  const nchw = Core.rgbaToNchwFloat32(rgba, 2, 1);
  assert.equal(nchw.length, 6);
  // R plane: [1.0, 0.0], G plane: [0.0, 1.0], B plane: [128/255, 64/255]
  assert.ok(Math.abs(nchw[0] - 1.0) < 1e-5);
  assert.ok(Math.abs(nchw[1] - 0.0) < 1e-5);
  assert.ok(Math.abs(nchw[2] - 0.0) < 1e-5);
  assert.ok(Math.abs(nchw[3] - 1.0) < 1e-5);
  assert.ok(Math.abs(nchw[4] - 128 / 255) < 1e-4);
  assert.ok(Math.abs(nchw[5] - 64 / 255) < 1e-4);
});

test('computeLetterbox fits a 4:3 frame into 640x640 with even vertical padding', () => {
  const lb = Core.computeLetterbox(640, 480, 640);
  assert.equal(lb.scale, 1);
  assert.equal(lb.newWidth, 640);
  assert.equal(lb.newHeight, 480);
  assert.equal(lb.padX, 0);
  assert.equal(lb.padY, 80);

  const portrait = Core.computeLetterbox(720, 1280, 640);
  assert.equal(portrait.newWidth, 360);
  assert.equal(portrait.newHeight, 640);
  assert.equal(portrait.padX, 140);
  assert.equal(portrait.padY, 0);
});

test('unletterboxBox maps model-input boxes back to the original frame', () => {
  const lb = Core.computeLetterbox(640, 480, 640); // 80px bars top and bottom
  // Box covering the whole picture area (inside the bars) maps to the full frame
  assert.deepEqual(Core.unletterboxBox([0, 80 / 640, 1, 560 / 640], lb), [0, 0, 1, 1]);
  // Box centered in the model input stays centered and keeps its true height
  const [x1, y1, x2, y2] = Core.unletterboxBox([0.25, 0.25, 0.75, 0.75], lb);
  assert.ok(Math.abs(x1 - 0.25) < 1e-9 && Math.abs(x2 - 0.75) < 1e-9);
  assert.ok(Math.abs(y1 - (160 - 80) / 480) < 1e-9);
  assert.ok(Math.abs(y2 - (480 - 80) / 480) < 1e-9);
  // Boxes reaching into the padding are clamped to the frame
  assert.deepEqual(Core.unletterboxBox([0, 0, 1, 1], lb), [0, 0, 1, 1]);
});

test('hazardThresholdFor lowers the cutoff for walking hazards, with a floor', () => {
  assert.ok(Math.abs(Core.hazardThresholdFor(0.45) - 0.30) < 1e-9);
  assert.equal(Core.hazardThresholdFor(0.25), 0.2);
  assert.ok(Core.isHazardLabel('Stairs'));
  assert.ok(Core.isHazardLabel('Path Holes'));
  assert.ok(Core.isHazardLabel('path_holes'));
  assert.ok(Core.isHazardLabel('Barriers'));
  assert.ok(!Core.isHazardLabel('Person'));
  assert.ok(!Core.isHazardLabel(undefined));
});

test('decodeYoloV8Output keeps low-score hazards and lists them before other objects', () => {
  const labels = ['Person', 'Stairs', 'Chair'];
  const numClasses = labels.length;
  const numAnchors = 3;
  const data = new Float32Array((4 + numClasses) * numAnchors);
  const set = (row, anchor, v) => { data[row * numAnchors + anchor] = v; };
  // anchor 0: person 0.80 on the left
  // anchor 1: stairs 0.32 in the center (but chair 0.40 on the same box)
  // anchor 2: chair 0.35 on the right (below the 0.45 cutoff)
  [[0.2, 0.5], [0.5, 0.5], [0.8, 0.5]].forEach(([x, y], a) => {
    set(0, a, x); set(1, a, y); set(2, a, 0.1); set(3, a, 0.1);
  });
  set(4 + 0, 0, 0.80);
  set(4 + 1, 1, 0.32);
  set(4 + 2, 1, 0.40);
  set(4 + 2, 2, 0.35);

  const plain = Core.decodeYoloV8Output(data, numClasses, numAnchors, labels, { confThreshold: 0.45 });
  assert.deepEqual(plain.map((d) => d.label), ['Person']);

  const dets = Core.decodeYoloV8Output(data, numClasses, numAnchors, labels, {
    confThreshold: 0.45,
    hazardThreshold: Core.hazardThresholdFor(0.45)
  });
  assert.deepEqual(dets.map((d) => d.label), ['Stairs', 'Person']);
  assert.equal(dets[0].hazard, true);
  assert.equal(dets[1].hazard, false);
  assert.ok(Math.abs(dets[0].score - 0.32) < 1e-6);
});

