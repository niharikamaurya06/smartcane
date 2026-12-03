/**
 * SmartCane Core Logic (shared between browser PWA and Node.js tests)
 * --------------------------------------------------------------------
 * Keep BLE UUIDs and thresholds synchronized with:
 *   /firmware/smart_cane/smart_cane.ino
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SmartCaneCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Must match smart_cane.ino
  const BLE_DEVICE_NAME = 'SmartCane';
  const SERVICE_UUID = '4fafc201-1fb5-459e-8fcc-c5c9c331914b';
  const DISTANCE_CHAR_UUID = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';
  const CONFIG_CHAR_UUID = 'a1e8f5b2-4c7d-4e9a-9b3f-1c2d3e4f5a6b';

  const DANGER_DISTANCE_CM = 50;
  const WARN_DISTANCE_CM = 100;
  const DEFAULT_ALERT_THRESHOLD_CM = 150;
  const MIN_THRESHOLD_CM = 50;
  const MAX_THRESHOLD_CM = 300;
  const MAX_SENSOR_RANGE_CM = 400;

  const REPEAT_COOLDOWN_DANGER_MS = 3000;
  const REPEAT_COOLDOWN_NORMAL_MS = 4500;
  const SIGNIFICANT_MOVE_CM = 40;
  const SIGNIFICANT_MOVE_COOLDOWN_MS = 1800;

  /**
   * Parses UTF-8 payload from DISTANCE_CHAR_UUID (e.g. "125" or "-1").
   * Returns integer cm, -1 for clear/out-of-range, or null if malformed.
   */
  function parseDistancePayload(rawText) {
    if (typeof rawText !== 'string') return null;
    const trimmed = rawText.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const value = parseInt(trimmed, 10);
    if (Number.isNaN(value)) return null;
    return value < 0 ? -1 : value;
  }

  /**
   * Parses JSON config payload from CONFIG_CHAR_UUID (e.g. '{"b":1,"t":150}').
   */
  function parseConfigPayload(rawText) {
    try {
      const obj = JSON.parse(rawText);
      const buzzerEnabled = typeof obj.b === 'number' ? obj.b !== 0 : true;
      let thresholdCm = typeof obj.t === 'number' ? Math.round(obj.t) : DEFAULT_ALERT_THRESHOLD_CM;
      thresholdCm = Math.max(MIN_THRESHOLD_CM, Math.min(MAX_THRESHOLD_CM, thresholdCm));
      return { buzzerEnabled, thresholdCm };
    } catch (_) {
      return null;
    }
  }

  /**
   * Serializes settings for CONFIG_CHAR_UUID write.
   */
  function encodeConfigPayload(buzzerEnabled, thresholdCm) {
    const t = Math.max(MIN_THRESHOLD_CM, Math.min(MAX_THRESHOLD_CM, Math.round(thresholdCm)));
    return JSON.stringify({ b: buzzerEnabled ? 1 : 0, t });
  }

  function cmToFeet(cm) {
    return cm / 30.48;
  }

  function formatFeetForSpeech(cm) {
    if (cm < 46) return '1 foot';
    const rounded = Math.round(cmToFeet(cm));
    const feet = Math.max(1, rounded);
    return `${feet} ${feet === 1 ? 'foot' : 'feet'}`;
  }

  function formatDistanceDisplay(cm, units) {
    if (cm === null || cm < 0) {
      return { primary: 'Clear', secondary: 'No obstacle within 400 cm' };
    }
    const feetStr = `${cmToFeet(cm).toFixed(1)} ft`;
    const cmStr = `${cm} cm`;
    if (units === 'cm') {
      return { primary: cmStr, secondary: feetStr };
    }
    return { primary: feetStr, secondary: cmStr };
  }

  /**
   * Maps distance (cm) + user threshold into an alert zone.
   */
  function classifyDistance(cm, thresholdCm = DEFAULT_ALERT_THRESHOLD_CM) {
    if (cm === null || cm < 0 || cm > thresholdCm) {
      return 'clear';
    }
    if (cm < DANGER_DISTANCE_CM) {
      return 'danger';
    }
    if (cm < WARN_DISTANCE_CM) {
      return 'warn';
    }
    return 'caution';
  }

  function buildAlertPhrase(cm, zone, units = 'feet') {
    if (zone === 'clear') {
      return 'Path clear';
    }
    if (zone === 'danger') {
      return 'Obstacle very close, stop';
    }
    const distWords = units === 'cm'
      ? `${cm} centimeters`
      : formatFeetForSpeech(cm);
    return `Obstacle detected ${distWords} in front`;
  }

  function createSpeechState() {
    return {
      lastSpokenZone: 'clear',
      lastSpokenAtMs: 0,
      lastSpokenCm: -1
    };
  }

  /**
   * Decides whether the app should speak now, preventing speech spam and stale queues.
   */
  function decideSpeechAlert(state, cm, settings, nowMs) {
    const zone = classifyDistance(cm, settings.thresholdCm);

    if (!settings.voiceEnabled) {
      return { speak: false, phrase: null, cancelPrevious: false, zone };
    }

    const elapsed = nowMs - state.lastSpokenAtMs;

    // 1. Transition back to clear: speak once when clearing an active obstacle
    if (zone === 'clear') {
      if (state.lastSpokenZone !== 'clear' && elapsed >= 800) {
        const phrase = buildAlertPhrase(cm, 'clear', settings.units);
        state.lastSpokenZone = 'clear';
        state.lastSpokenAtMs = nowMs;
        state.lastSpokenCm = -1;
        return { speak: true, phrase, cancelPrevious: true, zone };
      }
      return { speak: false, phrase: null, cancelPrevious: false, zone };
    }

    // 2. Immediate escalation to danger (<50 cm)
    if (zone === 'danger' && state.lastSpokenZone !== 'danger') {
      const phrase = buildAlertPhrase(cm, 'danger', settings.units);
      state.lastSpokenZone = 'danger';
      state.lastSpokenAtMs = nowMs;
      state.lastSpokenCm = cm;
      return { speak: true, phrase, cancelPrevious: true, zone };
    }

    // 3. Other zone transitions (e.g. clear -> caution, caution -> warn)
    if (zone !== state.lastSpokenZone) {
      // Avoid cutting off a "stop" warning too abruptly when stepping slightly back
      if (state.lastSpokenZone === 'danger' && elapsed < 1200) {
        return { speak: false, phrase: null, cancelPrevious: false, zone };
      }
      const phrase = buildAlertPhrase(cm, zone, settings.units);
      state.lastSpokenZone = zone;
      state.lastSpokenAtMs = nowMs;
      state.lastSpokenCm = cm;
      return { speak: true, phrase, cancelPrevious: true, zone };
    }

    // 4. Same obstacle zone persists: repeat on cooldown or significant movement
    const cooldown = zone === 'danger' ? REPEAT_COOLDOWN_DANGER_MS : REPEAT_COOLDOWN_NORMAL_MS;
    const movedSignificantly =
      state.lastSpokenCm >= 0 &&
      Math.abs(cm - state.lastSpokenCm) >= SIGNIFICANT_MOVE_CM &&
      elapsed >= SIGNIFICANT_MOVE_COOLDOWN_MS;

    if (elapsed >= cooldown || movedSignificantly) {
      const phrase = buildAlertPhrase(cm, zone, settings.units);
      state.lastSpokenZone = zone;
      state.lastSpokenAtMs = nowMs;
      state.lastSpokenCm = cm;
      return { speak: true, phrase, cancelPrevious: true, zone };
    }

    return { speak: false, phrase: null, cancelPrevious: false, zone };
  }

  /**
   * Computes average clearance for Scan Mode.
   * Out-of-range (-1) counts as MAX_SENSOR_RANGE_CM (400 cm) open space.
   */
  function averageClearance(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return null;
    let sum = 0;
    for (const s of samples) {
      const clamped = (s === null || s < 0 || s > MAX_SENSOR_RANGE_CM) ? MAX_SENSOR_RANGE_CM : s;
      sum += clamped;
    }
    return Math.round(sum / samples.length);
  }

  /**
   * Compares left vs right sweep readings honestly.
   */
  function evaluateScan(leftSamples, rightSamples) {
    const leftAvgCm = averageClearance(leftSamples);
    const rightAvgCm = averageClearance(rightSamples);

    if (leftAvgCm === null || rightAvgCm === null) {
      return {
        leftAvgCm,
        rightAvgCm,
        recommendation: 'error',
        phrase: 'Scan did not receive enough sensor readings. Please try again.'
      };
    }

    if (leftAvgCm < DANGER_DISTANCE_CM && rightAvgCm < DANGER_DISTANCE_CM) {
      return {
        leftAvgCm,
        rightAvgCm,
        recommendation: 'blocked',
        phrase: 'Both sides look blocked, stop and check carefully.'
      };
    }

    if (leftAvgCm >= 320 && rightAvgCm >= 320) {
      return {
        leftAvgCm,
        rightAvgCm,
        recommendation: 'both-clear',
        phrase: 'Both sides look clear ahead.'
      };
    }

    if (Math.abs(leftAvgCm - rightAvgCm) < 25) {
      return {
        leftAvgCm,
        rightAvgCm,
        recommendation: 'similar',
        phrase: 'Both sides have similar clearance. Proceed carefully.'
      };
    }

    if (leftAvgCm > rightAvgCm) {
      return {
        leftAvgCm,
        rightAvgCm,
        recommendation: 'left',
        phrase: 'Left looks clearer, turn left to avoid the obstacle.'
      };
    }

    return {
      leftAvgCm,
      rightAvgCm,
      recommendation: 'right',
      phrase: 'Right looks clearer, turn right to avoid the obstacle.'
    };
  }

  // --------------------------------------------------------------------------
  // Mobile Camera Vision Helpers (YOLOv8 TF.js + COCO-SSD + Speech Fusion)
  // --------------------------------------------------------------------------
  function cleanLabelName(rawLabel) {
    if (!rawLabel || typeof rawLabel !== 'string') return 'Obstacle';
    const spaced = rawLabel.replace(/[_-]+/g, ' ').trim();
    if (!spaced) return 'Obstacle';
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
  }

  // Walking hazards are flagged at a lower confidence than other objects: a
  // false "stairs" warning costs a second, a missed one can cause a fall.
  // At the default 45% slider setting hazards are reported from 30%.
  const HAZARD_LABELS = ['stairs', 'path holes', 'barriers'];
  const HAZARD_THRESHOLD_OFFSET = 0.15;
  const MIN_HAZARD_THRESHOLD = 0.2;

  function isHazardLabel(rawLabel) {
    if (!rawLabel || typeof rawLabel !== 'string') return false;
    return HAZARD_LABELS.includes(rawLabel.replace(/[_-]+/g, ' ').trim().toLowerCase());
  }

  function hazardThresholdFor(confThreshold) {
    return Math.max(MIN_HAZARD_THRESHOLD, confThreshold - HAZARD_THRESHOLD_OFFSET);
  }

  function getHorizontalZone(centerNormX) {
    if (centerNormX < 0.35) return 'on your left';
    if (centerNormX > 0.65) return 'on your right';
    return 'in front';
  }

  function computeIoU(boxA, boxB) {
    const x1 = Math.max(boxA[0], boxB[0]);
    const y1 = Math.max(boxA[1], boxB[1]);
    const x2 = Math.min(boxA[2], boxB[2]);
    const y2 = Math.min(boxA[3], boxB[3]);

    const interW = Math.max(0, x2 - x1);
    const interH = Math.max(0, y2 - y1);
    const interArea = interW * interH;
    if (interArea <= 0) return 0;

    const areaA = Math.max(0, boxA[2] - boxA[0]) * Math.max(0, boxA[3] - boxA[1]);
    const areaB = Math.max(0, boxB[2] - boxB[0]) * Math.max(0, boxB[3] - boxB[1]);
    const unionArea = areaA + areaB - interArea;
    return unionArea > 0 ? interArea / unionArea : 0;
  }

  function nonMaxSuppression(candidates, iouThreshold = 0.45, maxDetections = 10) {
    // Hazards first so they are kept, drawn as primary and spoken first even
    // when an unrelated object (e.g. a person) scores higher.
    const sorted = candidates.slice().sort(
      (a, b) => (b.hazard ? 1 : 0) - (a.hazard ? 1 : 0) || b.score - a.score
    );
    const kept = [];

    for (const cand of sorted) {
      let suppressed = false;
      for (const prev of kept) {
        if (prev.classId === cand.classId && computeIoU(prev.bbox, cand.bbox) > iouThreshold) {
          suppressed = true;
          break;
        }
      }
      if (!suppressed) {
        kept.push(cand);
        if (kept.length >= maxDetections) break;
      }
    }
    return kept;
  }

  /**
   * Decodes YOLOv8 TF.js output tensor of shape [1, 4 + numClasses, numAnchors]
   * flattened row-major into `flatData`, returning normalized [0..1] detections.
   */
  function decodeYoloV8Output(flatData, numClasses, numAnchors, labels, options = {}) {
    const confThreshold = typeof options.confThreshold === 'number' ? options.confThreshold : 0.35;
    const iouThreshold = typeof options.iouThreshold === 'number' ? options.iouThreshold : 0.45;
    const inputSize = typeof options.inputSize === 'number' ? options.inputSize : 640;
    const maxDetections = typeof options.maxDetections === 'number' ? options.maxDetections : 8;
    const hazardThreshold = typeof options.hazardThreshold === 'number' ? options.hazardThreshold : confThreshold;

    const rawLabelFor = (c) => (Array.isArray(labels) && labels[c] ? labels[c] : `Class ${c}`);
    const hazardClass = [];
    const classThreshold = [];
    for (let c = 0; c < numClasses; c++) {
      hazardClass[c] = isHazardLabel(rawLabelFor(c));
      classThreshold[c] = hazardClass[c] ? hazardThreshold : confThreshold;
    }

    const candidates = [];
    for (let a = 0; a < numAnchors; a++) {
      // Best class among those clearing their own threshold, so a 0.35 stairs
      // score is not hidden by a 0.40 (rejected) score for another class.
      let bestScore = 0;
      let bestClassId = -1;
      for (let c = 0; c < numClasses; c++) {
        const score = flatData[(4 + c) * numAnchors + a];
        if (score >= classThreshold[c] && score > bestScore) {
          bestScore = score;
          bestClassId = c;
        }
      }

      if (bestClassId < 0) continue;

      let xc = flatData[0 * numAnchors + a];
      let yc = flatData[1 * numAnchors + a];
      let w = flatData[2 * numAnchors + a];
      let h = flatData[3 * numAnchors + a];

      // Handle pixel-scaled outputs (0..640) as well as normalized (0..1)
      if (xc > 1.5 || yc > 1.5 || w > 1.5 || h > 1.5) {
        xc /= inputSize;
        yc /= inputSize;
        w /= inputSize;
        h /= inputSize;
      }

      const x1 = Math.max(0, Math.min(1, xc - w / 2));
      const y1 = Math.max(0, Math.min(1, yc - h / 2));
      const x2 = Math.max(0, Math.min(1, xc + w / 2));
      const y2 = Math.max(0, Math.min(1, yc + h / 2));

      const rawLabel = rawLabelFor(bestClassId);

      candidates.push({
        classId: bestClassId,
        label: cleanLabelName(rawLabel),
        score: bestScore,
        hazard: hazardClass[bestClassId],
        bbox: [x1, y1, x2, y2]
      });
    }

    return nonMaxSuppression(candidates, iouThreshold, maxDetections);
  }

  /**
   * Letterbox geometry matching Ultralytics training: scale the frame to fit
   * inside size x size keeping its aspect ratio, then pad the rest evenly
   * (gray 114). Stretching a 4:3 camera frame to a square instead distorts
   * object shapes the model never saw during training.
   */
  function computeLetterbox(srcWidth, srcHeight, size) {
    const w = Math.max(1, srcWidth);
    const h = Math.max(1, srcHeight);
    const scale = Math.min(size / w, size / h);
    const newWidth = Math.round(w * scale);
    const newHeight = Math.round(h * scale);
    return {
      size,
      scale,
      newWidth,
      newHeight,
      padX: Math.floor((size - newWidth) / 2),
      padY: Math.floor((size - newHeight) / 2)
    };
  }

  /**
   * Maps a bbox normalized to the letterboxed model input back to a bbox
   * normalized to the original camera frame, clamped to [0, 1].
   */
  function unletterboxBox(bbox, letterbox) {
    const { size, newWidth, newHeight, padX, padY } = letterbox;
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const mapX = (v) => clamp((v * size - padX) / newWidth);
    const mapY = (v) => clamp((v * size - padY) / newHeight);
    return [mapX(bbox[0]), mapY(bbox[1]), mapX(bbox[2]), mapY(bbox[3])];
  }

  /**
   * Converts RGBA Uint8ClampedArray (H*W*4) into NCHW Float32Array (3*H*W) normalized [0..1]
   * for YOLOv8 ONNX Runtime Web inference.
   */
  function rgbaToNchwFloat32(rgbaData, width, height) {
    const planeSize = width * height;
    const out = new Float32Array(3 * planeSize);
    for (let i = 0; i < planeSize; i++) {
      const base = i * 4;
      out[i] = rgbaData[base] / 255.0;
      out[planeSize + i] = rgbaData[base + 1] / 255.0;
      out[2 * planeSize + i] = rgbaData[base + 2] / 255.0;
    }
    return out;
  }

  function formatDetectionPhrase(detection, latestDistanceCm, units = 'feet', thresholdCm = DEFAULT_ALERT_THRESHOLD_CM) {
    if (!detection) return null;
    const name = cleanLabelName(detection.label);
    const centerX = (detection.bbox[0] + detection.bbox[2]) / 2;
    const direction = getHorizontalZone(centerX);

    if (
      direction === 'in front' &&
      typeof latestDistanceCm === 'number' &&
      latestDistanceCm >= 0 &&
      latestDistanceCm <= thresholdCm
    ) {
      const distWords = units === 'cm'
        ? `${latestDistanceCm} centimeters`
        : formatFeetForSpeech(latestDistanceCm);
      return `${name} ${distWords} in front`;
    }

    return `${name} ${direction}`;
  }

  function createVisionSpeechState() {
    return {
      lastLabel: '',
      lastDirection: '',
      lastSpokenAtMs: 0
    };
  }

  function decideVisionSpeech(visionState, detections, context, nowMs) {
    if (!context.voiceEnabled || !Array.isArray(detections) || detections.length === 0) {
      return { speak: false, phrase: null };
    }

    // Never override urgent ultrasonic <50 cm danger warnings
    const ultrasonicZone = classifyDistance(context.latestDistanceCm, context.thresholdCm);
    if (ultrasonicZone === 'danger') {
      return { speak: false, phrase: null };
    }

    // Pick highest-priority detection (largest confidence * area bias toward center)
    const top = detections[0];
    const centerX = (top.bbox[0] + top.bbox[2]) / 2;
    const direction = getHorizontalZone(centerX);
    const elapsed = nowMs - visionState.lastSpokenAtMs;

    const sameCue = top.label === visionState.lastLabel && direction === visionState.lastDirection;
    if (sameCue && elapsed < 4500) {
      return { speak: false, phrase: null };
    }
    if (!sameCue && elapsed < 1600) {
      return { speak: false, phrase: null };
    }

    const phrase = formatDetectionPhrase(top, context.latestDistanceCm, context.units, context.thresholdCm);
    visionState.lastLabel = top.label;
    visionState.lastDirection = direction;
    visionState.lastSpokenAtMs = nowMs;

    return { speak: true, phrase };
  }

  return {
    BLE_DEVICE_NAME,
    SERVICE_UUID,
    DISTANCE_CHAR_UUID,
    CONFIG_CHAR_UUID,
    DANGER_DISTANCE_CM,
    WARN_DISTANCE_CM,
    DEFAULT_ALERT_THRESHOLD_CM,
    MIN_THRESHOLD_CM,
    MAX_THRESHOLD_CM,
    MAX_SENSOR_RANGE_CM,
    parseDistancePayload,
    parseConfigPayload,
    encodeConfigPayload,
    cmToFeet,
    formatFeetForSpeech,
    formatDistanceDisplay,
    classifyDistance,
    buildAlertPhrase,
    createSpeechState,
    decideSpeechAlert,
    averageClearance,
    evaluateScan,
    cleanLabelName,
    getHorizontalZone,
    isHazardLabel,
    hazardThresholdFor,
    computeIoU,
    nonMaxSuppression,
    decodeYoloV8Output,
    computeLetterbox,
    unletterboxBox,
    rgbaToNchwFloat32,
    formatDetectionPhrase,
    createVisionSpeechState,
    decideVisionSpeech
  };
}));
