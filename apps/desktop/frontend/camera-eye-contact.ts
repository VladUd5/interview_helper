import { type EyeBox, type FaceLandmarks, clamp } from "./camera-face.js";

export const EYE_CROP_WIDTH = 128;
export const EYE_CROP_HEIGHT = 64;
export const EYE_BUDGET_MS = 33;
export const EYE_OVER_BUDGET_LIMIT = 5;
export const HEAD_TURN_SOFT_DEG = 20;
export const HEAD_TURN_HARD_DEG = 28;
export const BLINK_OPENNESS_MIN = 0.25;
export const BLINK_OPENNESS_FULL = 0.55;

export type EyeGuardReason = "active" | "blink" | "head-turn" | "occluded" | "no-face" | "budget-fallback";

export interface EyeContactGuardState {
  strength: number; // 0..1 effective blend weight
  reason: EyeGuardReason;
}

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface EyeCropResult {
  crop: Uint8Array;
  rect: PixelRect;
}

export interface EyeContactStats {
  enabled: boolean;
  active: boolean;
  fallbackToStage2: boolean;
  guardReason: EyeGuardReason;
  lastInferenceMs: number;
  avgInferenceMs: number;
  backend: "onnx" | "local-warp";
}

/**
 * Computes anti-uncanny ("glassy-eye") attenuation factor:
 * smoothly ramps strength down to 0 during blinking, head turn (> 25-30 deg),
 * hand/object occlusion, or missing face detection.
 */
export function computeEyeContactGuard(landmarks: FaceLandmarks): EyeContactGuardState {
  if (!landmarks.detected || landmarks.confidence < 0.25) {
    return { strength: 0, reason: "no-face" };
  }
  if (landmarks.occluded) {
    return { strength: 0, reason: "occluded" };
  }
  const absYaw = Math.abs(landmarks.yawDeg);
  const absPitch = Math.abs(landmarks.pitchDeg);
  const maxTurn = Math.max(absYaw, absPitch);
  if (maxTurn >= HEAD_TURN_HARD_DEG) {
    return { strength: 0, reason: "head-turn" };
  }
  const minOpenness = Math.min(landmarks.leftEye.openness, landmarks.rightEye.openness);
  if (minOpenness <= BLINK_OPENNESS_MIN) {
    return { strength: 0, reason: "blink" };
  }

  const turnWeight =
    maxTurn <= HEAD_TURN_SOFT_DEG
      ? 1
      : 1 - (maxTurn - HEAD_TURN_SOFT_DEG) / (HEAD_TURN_HARD_DEG - HEAD_TURN_SOFT_DEG);
  const blinkWeight = clamp(
    (minOpenness - BLINK_OPENNESS_MIN) / (BLINK_OPENNESS_FULL - BLINK_OPENNESS_MIN),
    0,
    1,
  );
  const strength = clamp(turnWeight * blinkWeight, 0, 1);

  const reason: EyeGuardReason =
    blinkWeight < 0.5 ? "blink" : turnWeight < 0.5 ? "head-turn" : "active";
  return { strength, reason };
}

/**
 * Extracts a compact 128x64 RGBA eye crop from a top-down full frame using bilinear sampling.
 */
export function extractEyeCropRgba(
  frameRgba: Uint8Array | Uint8ClampedArray,
  frameW: number,
  frameH: number,
  eye: EyeBox,
  cropW = EYE_CROP_WIDTH,
  cropH = EYE_CROP_HEIGHT,
): EyeCropResult {
  const rectW = Math.max(8, Math.round(eye.w * frameW));
  const rectH = Math.max(6, Math.round(eye.h * frameH));
  const x = clamp(Math.round(eye.cx * frameW - rectW * 0.5), 0, Math.max(0, frameW - rectW));
  const y = clamp(Math.round(eye.cy * frameH - rectH * 0.5), 0, Math.max(0, frameH - rectH));

  const crop = new Uint8Array(cropW * cropH * 4);
  for (let cy = 0; cy < cropH; cy++) {
    const sy = y + ((cy + 0.5) / cropH) * rectH - 0.5;
    const y0 = clamp(Math.floor(sy), 0, frameH - 1);
    const y1 = clamp(y0 + 1, 0, frameH - 1);
    const fy = clamp(sy - y0, 0, 1);

    for (let cx = 0; cx < cropW; cx++) {
      const sx = x + ((cx + 0.5) / cropW) * rectW - 0.5;
      const x0 = clamp(Math.floor(sx), 0, frameW - 1);
      const x1 = clamp(x0 + 1, 0, frameW - 1);
      const fx = clamp(sx - x0, 0, 1);

      const i00 = (y0 * frameW + x0) * 4;
      const i10 = (y0 * frameW + x1) * 4;
      const i01 = (y1 * frameW + x0) * 4;
      const i11 = (y1 * frameW + x1) * 4;
      const out = (cy * cropW + cx) * 4;

      for (let c = 0; c < 3; c++) {
        const top = frameRgba[i00 + c] * (1 - fx) + frameRgba[i10 + c] * fx;
        const bot = frameRgba[i01 + c] * (1 - fx) + frameRgba[i11 + c] * fx;
        crop[out + c] = Math.round(top * (1 - fy) + bot * fy);
      }
      crop[out + 3] = 255;
    }
  }
  return { crop, rect: { x, y, w: rectW, h: rectH } };
}

/**
 * Local zero-dependency geometric iris/pupil gaze redirection processor.
 * Locates the dark iris centroid inside the 128x64 eye crop and applies a smooth
 * radial warp gently nudging the pupil toward the eye center while preserving
 * eyelid contour and bright corneal specular highlights.
 */
export function redirectEyeGazeLocal(
  cropRgba: Uint8Array,
  width = EYE_CROP_WIDTH,
  height = EYE_CROP_HEIGHT,
  strength = 1,
): Uint8Array {
  const s = clamp(strength, 0, 1);
  if (s <= 0.01 || cropRgba.length < width * height * 4) {
    return new Uint8Array(cropRgba);
  }

  // Locate dark iris/pupil centroid inside inner eye ellipse (20%..80% X, 22%..78% Y)
  let sumX = 0;
  let sumY = 0;
  let weightSum = 0;
  const xMin = Math.floor(width * 0.2);
  const xMax = Math.ceil(width * 0.8);
  const yMin = Math.floor(height * 0.22);
  const yMax = Math.ceil(height * 0.78);

  for (let y = yMin; y < yMax; y++) {
    const row = y * width * 4;
    for (let x = xMin; x < xMax; x++) {
      const idx = row + x * 4;
      const luma = 0.299 * cropRgba[idx] + 0.587 * cropRgba[idx + 1] + 0.114 * cropRgba[idx + 2];
      if (luma < 85) {
        const w = (85 - luma) / 85;
        sumX += x * w;
        sumY += y * w;
        weightSum += w;
      }
    }
  }

  if (weightSum < 6) {
    return new Uint8Array(cropRgba);
  }

  const irisX = sumX / weightSum;
  const irisY = sumY / weightSum;
  const targetX = width * 0.5;
  const targetY = height * 0.48;

  // Cap displacement to subtle natural range (never exaggerates or distorts sclera)
  const shiftX = clamp((targetX - irisX) * 0.58 * s, -width * 0.14, width * 0.14);
  const shiftY = clamp((targetY - irisY) * 0.65 * s, -height * 0.18, height * 0.18);

  const out = new Uint8Array(cropRgba.length);
  const rx = width * 0.34;
  const ry = height * 0.32;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - targetX) / rx;
      const dy = (y - targetY) / ry;
      const r2 = dx * dx + dy * dy;
      const outIdx = (y * width + x) * 4;

      if (r2 >= 1) {
        out[outIdx] = cropRgba[outIdx];
        out[outIdx + 1] = cropRgba[outIdx + 1];
        out[outIdx + 2] = cropRgba[outIdx + 2];
        out[outIdx + 3] = 255;
        continue;
      }

      // Smooth cubic falloff so eyelid boundary remains completely anchored
      const falloff = (1 - r2) * (1 - r2);
      const srcX = clamp(x - shiftX * falloff, 0, width - 1);
      const srcY = clamp(y - shiftY * falloff, 0, height - 1);
      const x0 = Math.floor(srcX);
      const y0 = Math.floor(srcY);
      const x1 = Math.min(width - 1, x0 + 1);
      const y1 = Math.min(height - 1, y0 + 1);
      const fx = srcX - x0;
      const fy = srcY - y0;

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;

      for (let c = 0; c < 3; c++) {
        const top = cropRgba[i00 + c] * (1 - fx) + cropRgba[i10 + c] * fx;
        const bot = cropRgba[i01 + c] * (1 - fx) + cropRgba[i11 + c] * fx;
        const warped = Math.round(top * (1 - fy) + bot * fy);
        // Preserve bright corneal specular glint (highlights > 225)
        const orig = cropRgba[outIdx + c];
        out[outIdx + c] = orig > 228 ? Math.max(warped, orig) : warped;
      }
      out[outIdx + 3] = 255;
    }
  }
  return out;
}

/**
 * Smoothly feather-blends a corrected eye crop back into the full RGBA frame
 * using an elliptical feather mask so eyelid color and borders remain seamless.
 */
export function featherBlendEyeCrop(
  frameRgba: Uint8Array | Uint8ClampedArray,
  frameW: number,
  frameH: number,
  rect: PixelRect,
  correctedCrop: Uint8Array,
  cropW = EYE_CROP_WIDTH,
  cropH = EYE_CROP_HEIGHT,
  strength = 1,
): void {
  const s = clamp(strength, 0, 1);
  if (s <= 0.01 || rect.w <= 0 || rect.h <= 0) return;

  for (let dy = 0; dy < rect.h; dy++) {
    const fy = rect.y + dy;
    if (fy < 0 || fy >= frameH) continue;
    const ny = (dy + 0.5) / rect.h;
    const cy = Math.min(cropH - 1, Math.floor(ny * cropH));
    const ey = (ny - 0.5) * 2;

    for (let dx = 0; dx < rect.w; dx++) {
      const fx = rect.x + dx;
      if (fx < 0 || fx >= frameW) continue;
      const nx = (dx + 0.5) / rect.w;
      const ex = (nx - 0.5) * 2;
      const dist = Math.sqrt(ex * ex + ey * ey);
      if (dist >= 1) continue;

      // Smooth feather from inner 50% (full blend) to 100% (0 blend)
      const t = clamp((1 - dist) / 0.5, 0, 1);
      const alpha = t * t * (3 - 2 * t) * s;
      const cx = Math.min(cropW - 1, Math.floor(nx * cropW));
      const cIdx = (cy * cropW + cx) * 4;
      const fIdx = (fy * frameW + fx) * 4;

      frameRgba[fIdx] = Math.round(frameRgba[fIdx] * (1 - alpha) + correctedCrop[cIdx] * alpha);
      frameRgba[fIdx + 1] = Math.round(frameRgba[fIdx + 1] * (1 - alpha) + correctedCrop[cIdx + 1] * alpha);
      frameRgba[fIdx + 2] = Math.round(frameRgba[fIdx + 2] * (1 - alpha) + correctedCrop[cIdx + 2] * alpha);
    }
  }
}

/**
 * Monitors Eye Contact inference time and automatically falls back to Stage 2
 * if inference exceeds the 33 ms frame budget repeatedly.
 */
export class EyeContactBudgetGuard {
  private consecutiveOverBudget = 0;
  private avgMs = 0;
  private lastMs = 0;
  private tripped = false;

  record(inferenceMs: number): boolean {
    const ms = Math.max(0, inferenceMs);
    this.lastMs = ms;
    this.avgMs = this.avgMs === 0 ? ms : this.avgMs * 0.8 + ms * 0.2;
    if (ms > EYE_BUDGET_MS) {
      this.consecutiveOverBudget++;
      if (this.consecutiveOverBudget >= EYE_OVER_BUDGET_LIMIT) {
        this.tripped = true;
      }
    } else {
      this.consecutiveOverBudget = 0;
    }
    return !this.tripped;
  }

  isTripped(): boolean {
    return this.tripped;
  }

  lastInferenceMs(): number {
    return this.lastMs;
  }

  avgInferenceMs(): number {
    return this.avgMs;
  }

  reset(): void {
    this.consecutiveOverBudget = 0;
    this.avgMs = 0;
    this.lastMs = 0;
    this.tripped = false;
  }
}

export interface EyeWorkerRequest {
  type?: "frame" | "init";
  id: number;
  epoch: number;
  width: number;
  height: number;
  strength: number;
  leftCrop: ArrayBuffer;
  rightCrop: ArrayBuffer;
  onnxModelUrl?: string;
}

export interface EyeWorkerResponse {
  id: number;
  epoch: number;
  leftCrop: ArrayBuffer;
  rightCrop: ArrayBuffer;
  inferenceMs: number;
  backend: "onnx" | "local-warp";
}

/**
 * Dedicated worker client for Stage 3 Eye Contact.
 * Keeps inference off the main UI/render thread and cleanly terminates on stop/dispose.
 */
export class EyeContactController {
  private worker: Worker | null = null;
  private busy = false;
  private nextId = 1;
  private epoch = 1;
  private latestLeft: Uint8Array | null = null;
  private latestRight: Uint8Array | null = null;
  private latestBackend: "onnx" | "local-warp" = "local-warp";
  private guardReason: EyeGuardReason = "no-face";
  private budget = new EyeContactBudgetGuard();

  start(workerUrl = "./camera-eye-worker.js", onnxModelUrl?: string): void {
    // Only use the async worker for ONNX inference. Default local-warp runs in <1.5 ms
    // synchronously on the current frame, preventing stale N-k eye crops during head motion.
    if (!onnxModelUrl || this.worker || typeof Worker === "undefined") return;
    try {
      const worker = new Worker(workerUrl, { type: "module" });
      worker.onmessage = (event: MessageEvent<EyeWorkerResponse>) => {
        this.busy = false;
        const msg = event.data;
        if (!msg || msg.epoch !== this.epoch) return;
        this.latestLeft = new Uint8Array(msg.leftCrop);
        this.latestRight = new Uint8Array(msg.rightCrop);
        this.latestBackend = msg.backend;
        this.budget.record(msg.inferenceMs);
      };
      worker.onerror = () => {
        // Fall back cleanly to synchronous local-warp if module worker fails to load.
        this.busy = false;
        worker.terminate();
        if (this.worker === worker) {
          this.worker = null;
        }
      };
      if (onnxModelUrl) {
        worker.postMessage({ type: "init", onnxModelUrl });
      }
      this.worker = worker;
    } catch {
      this.worker = null;
    }
  }

  private clearStaleCrops(): void {
    this.epoch++;
    this.latestLeft = null;
    this.latestRight = null;
  }

  resetBudget(): void {
    this.budget.reset();
    this.clearStaleCrops();
  }

  /**
   * Processes one frame in-place when Eye Contact is enabled and within frame budget.
   * Dispatches eye crops asynchronously to the worker so rendering never stalls.
   */
  processFrame(
    frameRgba: Uint8Array | Uint8ClampedArray,
    frameW: number,
    frameH: number,
    landmarks: FaceLandmarks,
    enabled: boolean,
  ): EyeContactStats {
    if (!enabled) {
      this.guardReason = "no-face";
      if (this.latestLeft || this.latestRight) this.clearStaleCrops();
      return this.stats(false);
    }

    if (this.budget.isTripped()) {
      this.guardReason = "budget-fallback";
      if (this.latestLeft || this.latestRight) this.clearStaleCrops();
      return this.stats(true);
    }

    const guard = computeEyeContactGuard(landmarks);
    this.guardReason = guard.reason;
    if (guard.strength <= 0.01) {
      // Clear cached crops so blinking/head-turn never flashes stale eyes on return.
      if (this.latestLeft || this.latestRight) this.clearStaleCrops();
      return this.stats(true);
    }

    const left = extractEyeCropRgba(frameRgba, frameW, frameH, landmarks.leftEye);
    const right = extractEyeCropRgba(frameRgba, frameW, frameH, landmarks.rightEye);

    if (this.worker) {
      if (!this.busy) {
        this.busy = true;
        const leftBuf = new Uint8Array(left.crop).buffer;
        const rightBuf = new Uint8Array(right.crop).buffer;
        const req: EyeWorkerRequest = {
          type: "frame",
          id: this.nextId++,
          epoch: this.epoch,
          width: EYE_CROP_WIDTH,
          height: EYE_CROP_HEIGHT,
          strength: guard.strength,
          leftCrop: leftBuf,
          rightCrop: rightBuf,
        };
        this.worker.postMessage(req, [leftBuf, rightBuf]);
      }
      if (this.latestLeft && this.latestRight) {
        featherBlendEyeCrop(frameRgba, frameW, frameH, left.rect, this.latestLeft, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, guard.strength);
        featherBlendEyeCrop(frameRgba, frameW, frameH, right.rect, this.latestRight, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, guard.strength);
      }
    } else {
      // Synchronous fallback when Web Workers are unavailable (e.g. unit tests or WebKitGTK fallback)
      const t0 = performance.now();
      const leftOut = redirectEyeGazeLocal(left.crop, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, guard.strength);
      const rightOut = redirectEyeGazeLocal(right.crop, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, guard.strength);
      const dt = performance.now() - t0;
      if (this.budget.record(dt)) {
        featherBlendEyeCrop(frameRgba, frameW, frameH, left.rect, leftOut, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, guard.strength);
        featherBlendEyeCrop(frameRgba, frameW, frameH, right.rect, rightOut, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, guard.strength);
      }
    }

    return this.stats(true);
  }

  stats(enabled: boolean): EyeContactStats {
    const fallbackToStage2 = enabled && this.budget.isTripped();
    const active = enabled && !fallbackToStage2 && this.guardReason === "active";
    return {
      enabled,
      active,
      fallbackToStage2,
      guardReason: fallbackToStage2 ? "budget-fallback" : this.guardReason,
      lastInferenceMs: Math.round(this.budget.lastInferenceMs() * 10) / 10,
      avgInferenceMs: Math.round(this.budget.avgInferenceMs() * 10) / 10,
      backend: this.latestBackend,
    };
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.busy = false;
    this.clearStaleCrops();
    this.budget.reset();
  }
}
