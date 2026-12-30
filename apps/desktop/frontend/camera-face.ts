export type PreviewCompareMode = "after" | "before" | "split";
export type CameraEngineMode = "onnxSidecar" | "webgl2";
export type CameraBackgroundMode = "none" | "blur" | "preset" | "image";
export type CameraStudioPreset = "studio_slate" | "warm_office" | "nordic_light";
export type CameraExecutionProviderPref = "auto" | "cuda" | "directml" | "coreml" | "cpu";

export interface CameraEnhancementSettings {
  skin: number; // 0..100 UI scale (clamped internally to natural ceiling)
  light: number; // 0..100 UI scale (clamped internally to natural ceiling)
  autoFraming: number; // 0..100 UI scale
  backgroundBlur: boolean;
  eyeContact: boolean;
  compareMode: PreviewCompareMode;
}

export interface CameraStage1Settings {
  engine: CameraEngineMode;
  backgroundMode: CameraBackgroundMode;
  backgroundBlurStrength: number; // 0..100 UI scale
  backgroundPreset: CameraStudioPreset;
  preferredProvider: CameraExecutionProviderPref;
}

export const DEFAULT_CAMERA_SETTINGS: CameraEnhancementSettings = {
  skin: 35,
  light: 40,
  autoFraming: 55,
  backgroundBlur: false,
  eyeContact: false,
  compareMode: "after",
};

export const DEFAULT_CAMERA_STAGE1_SETTINGS: CameraStage1Settings = {
  engine: "onnxSidecar",
  backgroundMode: "none",
  backgroundBlurStrength: 55,
  backgroundPreset: "studio_slate",
  preferredProvider: "auto",
};

// Safe ceilings prevent users from ever dialing in an artificial "plastic" filter.
export const MAX_SKIN_STRENGTH = 0.55;
export const MAX_LIGHT_STRENGTH = 0.60;
export const MAX_AUTO_ZOOM = 1.24;
export const RULE_OF_THIRDS_EYE_Y = 0.35;

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function normalizeCameraSettings(raw: unknown): CameraEnhancementSettings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<CameraEnhancementSettings>;
  const compareMode: PreviewCompareMode =
    input.compareMode === "before" || input.compareMode === "split" ? input.compareMode : "after";
  return {
    skin: Math.round(clamp(Number(input.skin ?? DEFAULT_CAMERA_SETTINGS.skin), 0, 100)),
    light: Math.round(clamp(Number(input.light ?? DEFAULT_CAMERA_SETTINGS.light), 0, 100)),
    autoFraming: Math.round(clamp(Number(input.autoFraming ?? DEFAULT_CAMERA_SETTINGS.autoFraming), 0, 100)),
    backgroundBlur: input.backgroundBlur === true,
    eyeContact: input.eyeContact === true,
    compareMode,
  };
}

export function normalizeCameraStage1Settings(raw: unknown): CameraStage1Settings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<CameraStage1Settings>;
  const engine: CameraEngineMode = input.engine === "webgl2" ? "webgl2" : "onnxSidecar";
  const backgroundMode: CameraBackgroundMode =
    input.backgroundMode === "blur" ||
    input.backgroundMode === "preset" ||
    input.backgroundMode === "image"
      ? input.backgroundMode
      : "none";
  const backgroundPreset: CameraStudioPreset =
    input.backgroundPreset === "warm_office" || input.backgroundPreset === "nordic_light"
      ? input.backgroundPreset
      : "studio_slate";
  const rawPref = typeof input.preferredProvider === "string" ? input.preferredProvider.trim().toLowerCase() : "";
  const preferredProvider: CameraExecutionProviderPref =
    rawPref === "cuda"
      ? "cuda"
      : rawPref === "directml" || rawPref === "dml"
        ? "directml"
        : rawPref === "coreml"
          ? "coreml"
          : rawPref === "cpu"
            ? "cpu"
            : "auto";
  return {
    engine,
    backgroundMode,
    backgroundBlurStrength: Math.round(
      clamp(Number(input.backgroundBlurStrength ?? DEFAULT_CAMERA_STAGE1_SETTINGS.backgroundBlurStrength), 0, 100),
    ),
    backgroundPreset,
    preferredProvider,
  };
}

export function skinStrengthFromSlider(slider: number): number {
  return (clamp(slider, 0, 100) / 100) * MAX_SKIN_STRENGTH;
}

export function lightStrengthFromSlider(slider: number): number {
  return (clamp(slider, 0, 100) / 100) * MAX_LIGHT_STRENGTH;
}

export interface EyeBox {
  cx: number; // normalized 0..1
  cy: number; // normalized 0..1
  w: number;  // normalized 0..1
  h: number;  // normalized 0..1
  openness: number; // 0 (closed/blink) .. 1 (open)
}

export interface FaceLandmarks {
  detected: boolean;
  cx: number;
  cy: number;
  radiusX: number;
  radiusY: number;
  eyeLineY: number;
  leftEye: EyeBox;
  rightEye: EyeBox;
  yawDeg: number;
  pitchDeg: number;
  occluded: boolean;
  confidence: number;
}

export const DEFAULT_FACE_LANDMARKS: FaceLandmarks = {
  detected: false,
  cx: 0.5,
  cy: 0.44,
  radiusX: 0.14,
  radiusY: 0.22,
  eyeLineY: 0.37,
  leftEye: { cx: 0.445, cy: 0.37, w: 0.08, h: 0.06, openness: 1 },
  rightEye: { cx: 0.555, cy: 0.37, w: 0.08, h: 0.06, openness: 1 },
  yawDeg: 0,
  pitchDeg: 0,
  occluded: false,
  confidence: 0,
};

export interface FrameTransform {
  offsetX: number; // normalized UV shift (-0.25..0.25)
  offsetY: number; // normalized UV shift (-0.25..0.25)
  zoom: number;    // 1.0..MAX_AUTO_ZOOM
}

/**
 * Maps landmarks from raw camera coordinates into the auto-framed output image coordinates
 * (exact inverse of `framedUv(uv) = (uv - 0.5) / zoom + 0.5 + offset` in the GPU shader).
 */
export function transformLandmarksForAutoFrame(
  landmarks: FaceLandmarks,
  transform: FrameTransform,
): FaceLandmarks {
  const zoom = Math.max(1, transform.zoom);
  const mapX = (x: number) => clamp((x - 0.5 - transform.offsetX) * zoom + 0.5, 0.02, 0.98);
  const mapY = (y: number) => clamp((y - 0.5 - transform.offsetY) * zoom + 0.5, 0.02, 0.98);
  const mapEye = (eye: EyeBox): EyeBox => ({
    cx: mapX(eye.cx),
    cy: mapY(eye.cy),
    w: clamp(eye.w * zoom, 0.03, 0.25),
    h: clamp(eye.h * zoom, 0.02, 0.18),
    openness: eye.openness,
  });

  return {
    ...landmarks,
    cx: mapX(landmarks.cx),
    cy: mapY(landmarks.cy),
    radiusX: clamp(landmarks.radiusX * zoom, 0.06, 0.45),
    radiusY: clamp(landmarks.radiusY * zoom, 0.08, 0.55),
    eyeLineY: mapY(landmarks.eyeLineY),
    leftEye: mapEye(landmarks.leftEye),
    rightEye: mapEye(landmarks.rightEye),
  };
}

export interface WhiteBalanceGains {
  r: number;
  g: number;
  b: number;
}

export const DEFAULT_WB_GAINS: WhiteBalanceGains = { r: 1, g: 1, b: 1 };

/**
 * Critically damped / EMA auto-framer that keeps the eyes near the rule-of-thirds
 * line without sudden camera jumps.
 */
export class AutoFramer {
  private current: FrameTransform = { offsetX: 0, offsetY: 0, zoom: 1 };

  reset(): void {
    this.current = { offsetX: 0, offsetY: 0, zoom: 1 };
  }

  update(landmarks: FaceLandmarks, strengthSlider: number, dtSeconds: number): FrameTransform {
    const strength = clamp(strengthSlider, 0, 100) / 100;
    const dt = clamp(dtSeconds, 0.005, 0.2);
    // Exponential smoothing factor (~0.35s time constant for natural tripod-like pan)
    const alpha = 1 - Math.exp(-dt / 0.35);

    let targetZoom = 1;
    let targetX = 0;
    let targetY = 0;

    if (strength > 0.01 && landmarks.detected && landmarks.confidence > 0.25) {
      // Ideal face radiusY is ~0.23 of frame height; gently zoom in if face is smaller.
      const desiredRadiusY = 0.23;
      const rawZoom = clamp(desiredRadiusY / Math.max(landmarks.radiusY, 0.10), 1.0, MAX_AUTO_ZOOM);
      targetZoom = 1 + (rawZoom - 1) * strength;

      // Center face horizontally and place eyes on rule-of-thirds line.
      const maxShift = (targetZoom - 1) / (2 * targetZoom) + 0.08 * strength;
      const rawDx = (landmarks.cx - 0.5) * strength;
      const rawDy = (landmarks.eyeLineY - RULE_OF_THIRDS_EYE_Y) * strength;

      // Apply smooth deadband (2.0%) so micro-breathing doesn't cause jitter.
      const deadband = 0.02;
      targetX = Math.abs(rawDx) < deadband ? 0 : clamp(rawDx, -maxShift, maxShift);
      targetY = Math.abs(rawDy) < deadband ? 0 : clamp(rawDy, -maxShift, maxShift);
    }

    this.current = {
      offsetX: this.current.offsetX + (targetX - this.current.offsetX) * alpha,
      offsetY: this.current.offsetY + (targetY - this.current.offsetY) * alpha,
      zoom: this.current.zoom + (targetZoom - this.current.zoom) * alpha,
    };
    return { ...this.current };
  }
}

/**
 * Fast local skin-chromaticity + eye-band contrast face landmark estimator.
 * Operates on a downscaled RGBA buffer (e.g. 160x90) in < 1.5 ms with zero network calls.
 */
export function estimateFaceLandmarks(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  previous: FaceLandmarks = DEFAULT_FACE_LANDMARKS,
): FaceLandmarks {
  if (width < 16 || height < 16 || rgba.length < width * height * 4) {
    return previous;
  }

  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumYY = 0;
  let weightSum = 0;

  // Focus search in central 80% horizontally and upper 85% vertically
  const minX = Math.floor(width * 0.1);
  const maxX = Math.ceil(width * 0.9);
  const minY = Math.floor(height * 0.05);
  const maxY = Math.ceil(height * 0.85);

  for (let y = minY; y < maxY; y++) {
    const row = y * width * 4;
    const ny = y / height;
    for (let x = minX; x < maxX; x++) {
      const idx = row + x * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];

      // YCbCr skin-tone range (inclusive across light/medium/dark skin tones)
      const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;

      if (yLuma > 38 && yLuma < 245 && cb >= 76 && cb <= 129 && cr >= 131 && cr <= 176) {
        const nx = x / width;
        // Mild spatial prior toward previous face center to avoid background skin distractions
        const dx = nx - previous.cx;
        const dy = ny - previous.cy;
        const prior = previous.detected ? Math.exp(-(dx * dx + dy * dy) / 0.12) : 1;
        const w = 0.35 + 0.65 * prior;
        sumX += nx * w;
        sumY += ny * w;
        sumXX += nx * nx * w;
        sumYY += ny * ny * w;
        weightSum += w;
      }
    }
  }

  const totalArea = (maxX - minX) * (maxY - minY);
  const coverage = weightSum / Math.max(totalArea, 1);

  if (coverage < 0.015) {
    return {
      ...previous,
      detected: false,
      confidence: Math.max(0, previous.confidence * 0.7),
    };
  }

  const rawCx = sumX / weightSum;
  const rawCy = sumY / weightSum;
  const varX = Math.max(0.0025, sumXX / weightSum - rawCx * rawCx);
  const varY = Math.max(0.004, sumYY / weightSum - rawCy * rawCy);
  const rawRadiusX = clamp(Math.sqrt(varX) * 1.85, 0.08, 0.28);
  const rawRadiusY = clamp(Math.sqrt(varY) * 1.95, 0.12, 0.38);

  // Temporal smoothing for rock-solid landmarks
  const blend = previous.detected ? 0.35 : 0.85;
  const cx = previous.cx + (rawCx - previous.cx) * blend;
  const cy = previous.cy + (rawCy - previous.cy) * blend;
  const radiusX = previous.radiusX + (rawRadiusX - previous.radiusX) * blend;
  const radiusY = previous.radiusY + (rawRadiusY - previous.radiusY) * blend;

  const eyeLineY = clamp(cy - radiusY * 0.24, 0.12, 0.78);
  const eyeOffsetX = radiusX * 0.42;
  const eyeW = clamp(radiusX * 0.56, 0.04, 0.14);
  const eyeH = clamp(radiusY * 0.24, 0.03, 0.10);

  const leftStats = measureEyeRegion(rgba, width, height, cx - eyeOffsetX, eyeLineY, eyeW, eyeH);
  const rightStats = measureEyeRegion(rgba, width, height, cx + eyeOffsetX, eyeLineY, eyeW, eyeH);

  // Estimate head yaw from left vs right skin-cheek balance around face center
  const yawDeg = clamp(estimateYawDeg(rgba, width, height, cx, cy, radiusX, radiusY), -45, 45);
  const pitchDeg = clamp((eyeLineY - RULE_OF_THIRDS_EYE_Y) * 55, -30, 30);

  // Hand/object occlusion: if both eye boxes become uniformly bright/skin-colored with almost zero dark iris contrast
  const occluded = leftStats.darkRatio < 0.015 && rightStats.darkRatio < 0.015 && leftStats.contrast < 8 && rightStats.contrast < 8;

  return {
    detected: true,
    cx,
    cy,
    radiusX,
    radiusY,
    eyeLineY,
    leftEye: {
      cx: clamp(cx - eyeOffsetX, 0.05, 0.95),
      cy: eyeLineY,
      w: eyeW,
      h: eyeH,
      openness: leftStats.openness,
    },
    rightEye: {
      cx: clamp(cx + eyeOffsetX, 0.05, 0.95),
      cy: eyeLineY,
      w: eyeW,
      h: eyeH,
      openness: rightStats.openness,
    },
    yawDeg,
    pitchDeg,
    occluded,
    confidence: clamp(coverage * 6, 0.2, 1),
  };
}

function measureEyeRegion(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  w: number,
  h: number,
): { openness: number; darkRatio: number; contrast: number } {
  const x0 = Math.max(0, Math.floor((cx - w * 0.5) * width));
  const x1 = Math.min(width - 1, Math.ceil((cx + w * 0.5) * width));
  const y0 = Math.max(0, Math.floor((cy - h * 0.5) * height));
  const y1 = Math.min(height - 1, Math.ceil((cy + h * 0.5) * height));

  let sum = 0;
  let sumSq = 0;
  let minLuma = 255;
  let count = 0;
  let darkCount = 0;

  for (let y = y0; y <= y1; y++) {
    const row = y * width * 4;
    for (let x = x0; x <= x1; x++) {
      const idx = row + x * 4;
      const luma = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      sum += luma;
      sumSq += luma * luma;
      if (luma < minLuma) minLuma = luma;
      count++;
    }
  }

  if (count === 0) {
    return { openness: 0, darkRatio: 0, contrast: 0 };
  }

  const mean = sum / count;
  const std = Math.sqrt(Math.max(0, sumSq / count - mean * mean));
  const darkThreshold = Math.max(20, mean - Math.max(18, std * 0.85));

  for (let y = y0; y <= y1; y++) {
    const row = y * width * 4;
    for (let x = x0; x <= x1; x++) {
      const idx = row + x * 4;
      const luma = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      if (luma < darkThreshold) darkCount++;
    }
  }

  const darkRatio = darkCount / count;
  // An open eye has distinct sclera/iris contrast and a compact dark iris/pupil cluster.
  const openness = clamp((std / 24) * 0.65 + clamp(darkRatio / 0.18, 0, 1) * 0.35, 0, 1);
  return { openness, darkRatio, contrast: std };
}

function estimateYawDeg(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusX: number,
  radiusY: number,
): number {
  const xStart = Math.max(0, Math.floor((cx - radiusX) * width));
  const xMid = Math.floor(cx * width);
  const xEnd = Math.min(width - 1, Math.ceil((cx + radiusX) * width));
  const yStart = Math.max(0, Math.floor((cy - radiusY * 0.4) * height));
  const yEnd = Math.min(height - 1, Math.ceil((cy + radiusY * 0.4) * height));

  let leftSkin = 0;
  let rightSkin = 0;
  for (let y = yStart; y <= yEnd; y++) {
    const row = y * width * 4;
    for (let x = xStart; x <= xEnd; x++) {
      const idx = row + x * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
      if (cb >= 76 && cb <= 129 && cr >= 131 && cr <= 176) {
        if (x < xMid) leftSkin++;
        else rightSkin++;
      }
    }
  }
  const total = leftSkin + rightSkin;
  if (total < 12) return 0;
  const asymmetry = (rightSkin - leftSkin) / total; // -1..1
  return asymmetry * 48;
}

/**
 * Estimates gentle, temporally-damped auto white balance gains to neutralize
 * yellow/blue indoor lighting casts without sudden color shifts.
 */
export function estimateWhiteBalanceGains(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  previous: WhiteBalanceGains = DEFAULT_WB_GAINS,
): WhiteBalanceGains {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  const stride = Math.max(1, Math.floor((width * height) / 1200));
  for (let i = 0; i < width * height; i += stride) {
    const idx = i * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if (luma > 30 && luma < 235) {
      sumR += r;
      sumG += g;
      sumB += b;
      count++;
    }
  }

  if (count < 20) return previous;
  const avgR = sumR / count;
  const avgG = sumG / count;
  const avgB = sumB / count;
  const gray = (avgR + avgG + avgB) / 3;

  const targetR = clamp(gray / Math.max(avgR, 1), 0.88, 1.14);
  const targetG = clamp(gray / Math.max(avgG, 1), 0.92, 1.08);
  const targetB = clamp(gray / Math.max(avgB, 1), 0.88, 1.16);

  const alpha = 0.08;
  return {
    r: previous.r + (targetR - previous.r) * alpha,
    g: previous.g + (targetG - previous.g) * alpha,
    b: previous.b + (targetB - previous.b) * alpha,
  };
}
