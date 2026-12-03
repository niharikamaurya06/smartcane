/**
 * SmartCane Camera Vision Detector
 * ---------------------------------
 * 1. Requests rear mobile camera via getUserMedia (facingMode: environment).
 * 2. Auto-loads a custom Kaggle YOLOv8 model if present at:
 *      - ./models/custom/best.onnx + ./models/custom/labels.json (via ONNX Runtime Web)
 *      - OR ./models/custom/model.json + ./models/custom/labels.json (via TensorFlow.js)
 * 3. Otherwise falls back to built-in TensorFlow.js COCO-SSD (lite_mobilenet_v2)
 *    so camera object detection works immediately in any mobile Chrome browser.
 */
(function (root) {
  'use strict';

  const Core = root.SmartCaneCore;

  // WebGPU bundle (WebGPU + WASM fallback) for phones that expose a GPU adapter,
  // plain WASM bundle otherwise (smaller download). The default ort.min.js bundle
  // uses the deprecated WebGL backend, which lacks some YOLOv8 operators.
  const ORT_WEBGPU_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.webgpu.min.js';
  const ORT_WASM_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.wasm.min.js';
  const ORT_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const TFJS_CDN = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js';
  const COCO_CDN = 'https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js';

  const CUSTOM_ONNX_URL = './models/custom/best.onnx';
  const CUSTOM_TFJS_URL = './models/custom/model.json';
  const CUSTOM_LABELS_URL = './models/custom/labels.json';

  const loadedScripts = new Set();

  function loadScriptOnce(src) {
    if (loadedScripts.has(src)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        loadedScripts.add(src);
        resolve();
        return;
      }
      const script = document.createElement('script');
      // CORS mode so the service worker gets a readable (cacheable) response
      // instead of an opaque one, which keeps detection working offline.
      script.crossOrigin = 'anonymous';
      script.src = src;
      script.async = true;
      script.onload = () => {
        loadedScripts.add(src);
        resolve();
      };
      script.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(script);
    });
  }

  async function hasWebGpu() {
    try {
      if (!navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') return false;
      return Boolean(await navigator.gpu.requestAdapter());
    } catch (_) {
      return false;
    }
  }

  class VisionDetector {
    constructor(options) {
      this.video = options.video;
      this.canvas = options.canvas;
      this.ctx = this.canvas.getContext('2d');
      this.onDetections = options.onDetections || (() => {});
      this.onStatus = options.onStatus || (() => {});
      this.onError = options.onError || (() => {});

      this.stream = null;
      this.running = false;
      this.rafId = null;
      this.busy = false;
      this.facingMode = 'environment';
      this.confThreshold = 0.45;
      this.lastInferMs = 0;
      this.inferIntervalMs = 180; // ~5.5 FPS keeps mobile battery & UI responsive

      this.modelType = null; // 'custom-onnx' | 'custom-yolo-tfjs' | 'coco-ssd'
      this.model = null;
      this.customLabels = [];
      this.yoloInputSize = 640;

      // Offscreen canvas holding the letterboxed YOLOv8 input frame (640x640)
      this.prepCanvas = document.createElement('canvas');
      this.prepCtx = this.prepCanvas.getContext('2d', { willReadFrequently: true });
    }

    async fetchCustomLabels() {
      try {
        const res = await fetch(CUSTOM_LABELS_URL);
        if (!res.ok) return null;
        const json = await res.json();
        return Array.isArray(json) ? json : Object.values(json);
      } catch (_) {
        return null;
      }
    }

    async ensureModelLoaded() {
      if (this.model) return;

      const customLabels = await this.fetchCustomLabels();

      // 1. Prefer custom ONNX YOLOv8 model (exported cleanly from Kaggle/Ultralytics)
      if (customLabels) {
        try {
          const onnxHead = await fetch(CUSTOM_ONNX_URL, { method: 'HEAD' });
          if (onnxHead.ok) {
            const useWebGpu = await hasWebGpu();
            this.onStatus(`Loading ONNX Runtime (${useWebGpu ? 'WebGPU' : 'WASM'}) & custom Kaggle YOLOv8 model...`);
            await loadScriptOnce(useWebGpu ? ORT_WEBGPU_CDN : ORT_WASM_CDN);
            root.ort.env.wasm.wasmPaths = ORT_WASM_BASE;
            this.customLabels = customLabels;
            // ORT tries providers in order and falls back to WASM if WebGPU fails to init.
            this.model = await root.ort.InferenceSession.create(CUSTOM_ONNX_URL, {
              executionProviders: useWebGpu ? ['webgpu', 'wasm'] : ['wasm']
            });
            this.modelType = 'custom-onnx';
            this.onStatus(`Model ready: Custom Kaggle YOLOv8 ONNX, ${useWebGpu ? 'WebGPU' : 'WASM'} (${this.customLabels.length} classes)`);
            return;
          }
        } catch (err) {
          console.warn('Custom ONNX load failed, checking other models:', err);
        }
      }

      // 2. Load TensorFlow.js runtime (for custom TF.js model or built-in COCO-SSD)
      this.onStatus('Loading TensorFlow.js runtime...');
      await loadScriptOnce(TFJS_CDN);
      if (root.tf && typeof root.tf.ready === 'function') {
        await root.tf.ready();
      }

      if (customLabels) {
        try {
          const tfjsHead = await fetch(CUSTOM_TFJS_URL, { method: 'HEAD' });
          if (tfjsHead.ok) {
            this.onStatus('Loading custom Kaggle YOLOv8 TF.js model...');
            this.customLabels = customLabels;
            this.model = await root.tf.loadGraphModel(CUSTOM_TFJS_URL);
            const inputShape = this.model.inputs && this.model.inputs[0] && this.model.inputs[0].shape;
            if (Array.isArray(inputShape) && typeof inputShape[1] === 'number' && inputShape[1] > 0) {
              this.yoloInputSize = inputShape[1];
            }
            this.modelType = 'custom-yolo-tfjs';
            this.onStatus(`Model ready: Custom Kaggle YOLOv8 TF.js (${this.customLabels.length} classes)`);
            return;
          }
        } catch (_) {
          // Fall back to built-in COCO-SSD
        }
      }

      // 3. Built-in COCO-SSD fallback (works out of the box)
      this.onStatus('Loading built-in COCO-SSD object detector...');
      await loadScriptOnce(COCO_CDN);
      this.model = await root.cocoSsd.load({ base: 'lite_mobilenet_v2' });
      this.modelType = 'coco-ssd';
      this.onStatus('Model ready: Built-in COCO-SSD (80 classes)');
    }

    async start(facingMode = this.facingMode) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Camera access is not supported in this browser or requires HTTPS / localhost.');
      }

      this.stopCameraOnly();
      this.facingMode = facingMode;

      this.onStatus('Requesting camera permission...');
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: this.facingMode },
          width: { ideal: 640 },
          height: { ideal: 480 }
        }
      });

      this.video.srcObject = this.stream;
      await this.video.play();

      this.syncCanvasSize();
      await this.ensureModelLoaded();

      this.running = true;
      this.loop();
    }

    async flipCamera() {
      const next = this.facingMode === 'environment' ? 'user' : 'environment';
      await this.start(next);
    }

    setConfidenceThreshold(val) {
      this.confThreshold = Math.max(0.2, Math.min(0.9, val));
    }

    syncCanvasSize() {
      const vw = this.video.videoWidth || 640;
      const vh = this.video.videoHeight || 480;
      if (this.canvas.width !== vw || this.canvas.height !== vh) {
        this.canvas.width = vw;
        this.canvas.height = vh;
      }
    }

    stopCameraOnly() {
      this.running = false;
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      if (this.stream) {
        this.stream.getTracks().forEach((track) => track.stop());
        this.stream = null;
      }
      this.video.srcObject = null;
    }

    stop() {
      this.stopCameraOnly();
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.onDetections([]);
    }

    /**
     * Draws the current video frame onto prepCanvas letterboxed to the model's
     * square input (aspect ratio kept, gray 114 padding, as in YOLOv8 training).
     * Returns the geometry needed to map boxes back to the camera frame.
     */
    drawLetterboxedFrame() {
      const size = this.yoloInputSize;
      if (this.prepCanvas.width !== size || this.prepCanvas.height !== size) {
        this.prepCanvas.width = size;
        this.prepCanvas.height = size;
      }
      const lb = Core.computeLetterbox(this.video.videoWidth, this.video.videoHeight, size);
      this.prepCtx.fillStyle = 'rgb(114, 114, 114)';
      this.prepCtx.fillRect(0, 0, size, size);
      this.prepCtx.drawImage(this.video, lb.padX, lb.padY, lb.newWidth, lb.newHeight);
      return lb;
    }

    mapToCameraFrame(detections, letterbox) {
      return detections.map((det) => ({ ...det, bbox: Core.unletterboxBox(det.bbox, letterbox) }));
    }

    async detectFrame() {
      if (!this.model || this.video.readyState < 2) return [];
      this.syncCanvasSize();

      if (this.modelType === 'coco-ssd') {
        const raw = await this.model.detect(this.video, 10, this.confThreshold);
        const vw = this.canvas.width || 1;
        const vh = this.canvas.height || 1;
        return raw.map((item) => {
          const [x, y, w, h] = item.bbox;
          return {
            classId: item.class,
            label: Core.cleanLabelName(item.class),
            score: item.score,
            bbox: [
              Math.max(0, x / vw),
              Math.max(0, y / vh),
              Math.min(1, (x + w) / vw),
              Math.min(1, (y + h) / vh)
            ]
          };
        });
      }

      if (this.modelType === 'custom-onnx') {
        const size = this.yoloInputSize;
        const letterbox = this.drawLetterboxedFrame();
        const imgData = this.prepCtx.getImageData(0, 0, size, size).data;
        const nchw = Core.rgbaToNchwFloat32(imgData, size, size);
        const inputName = this.model.inputNames[0];
        const outputName = this.model.outputNames[0];
        const tensor = new root.ort.Tensor('float32', nchw, [1, 3, size, size]);
        const outputs = await this.model.run({ [inputName]: tensor });
        const out = outputs[outputName];
        const numFeatures = out.dims[1];
        const numAnchors = out.dims[2];
        const numClasses = numFeatures - 4;
        const detections = Core.decodeYoloV8Output(out.data, numClasses, numAnchors, this.customLabels, {
          confThreshold: this.confThreshold,
          hazardThreshold: Core.hazardThresholdFor(this.confThreshold),
          inputSize: size
        });
        return this.mapToCameraFrame(detections, letterbox);
      }

      // Custom YOLOv8 TF.js graph model path
      const tf = root.tf;
      const size = this.yoloInputSize;
      const letterbox = this.drawLetterboxedFrame();
      const inputTensor = tf.tidy(() =>
        tf.browser.fromPixels(this.prepCanvas)
          .toFloat()
          .div(255.0)
          .expandDims(0)
      );

      let outputTensor = null;
      try {
        const res = await this.model.executeAsync(inputTensor);
        outputTensor = Array.isArray(res) ? res[0] : res;
        const shape = outputTensor.shape;
        const flat = await outputTensor.data();
        const numFeatures = shape[1];
        const numAnchors = shape[2];
        const numClasses = numFeatures - 4;
        const detections = Core.decodeYoloV8Output(flat, numClasses, numAnchors, this.customLabels, {
          confThreshold: this.confThreshold,
          hazardThreshold: Core.hazardThresholdFor(this.confThreshold),
          inputSize: size
        });
        return this.mapToCameraFrame(detections, letterbox);
      } finally {
        inputTensor.dispose();
        if (outputTensor) outputTensor.dispose();
      }
    }

    drawBoxes(detections) {
      const w = this.canvas.width;
      const h = this.canvas.height;
      this.ctx.clearRect(0, 0, w, h);

      if (!detections.length) return;

      this.ctx.lineWidth = 3;
      this.ctx.font = '600 14px "Instrument Sans", system-ui, sans-serif';

      detections.forEach((det, idx) => {
        const [nx1, ny1, nx2, ny2] = det.bbox;
        const x = nx1 * w;
        const y = ny1 * h;
        const bw = Math.max(8, (nx2 - nx1) * w);
        const bh = Math.max(8, (ny2 - ny1) * h);

        const isPrimary = idx === 0;
        const strokeColor = isPrimary ? '#FFB4A4' : '#8FD1D9';
        const pillBg = isPrimary ? '#AA361E' : '#004349';

        this.ctx.strokeStyle = strokeColor;
        this.ctx.strokeRect(x, y, bw, bh);

        const pct = Math.round(det.score * 100);
        const text = `${det.label} ${pct}%`;
        const textW = this.ctx.measureText(text).width;
        const labelX = Math.max(0, Math.min(w - textW - 14, x));
        const labelY = y > 26 ? y - 24 : y + 4;

        this.ctx.fillStyle = pillBg;
        this.ctx.fillRect(labelX, labelY, textW + 12, 22);
        this.ctx.fillStyle = '#FFFFFF';
        this.ctx.fillText(text, labelX + 6, labelY + 16);
      });
    }

    loop() {
      if (!this.running) return;
      const now = performance.now();

      if (!this.busy && now - this.lastInferMs >= this.inferIntervalMs) {
        this.busy = true;
        this.lastInferMs = now;

        this.detectFrame()
          .then((detections) => {
            if (!this.running) return;
            this.drawBoxes(detections);
            this.onDetections(detections);
          })
          .catch((err) => {
            if (!this.running) return;
            this.onError(err);
          })
          .finally(() => {
            this.busy = false;
          });
      }

      this.rafId = requestAnimationFrame(() => this.loop());
    }
  }

  root.SmartCaneVision = { VisionDetector };
})(typeof self !== 'undefined' ? self : this);
