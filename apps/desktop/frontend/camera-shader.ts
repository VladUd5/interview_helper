import {
  type CameraEnhancementSettings,
  type CameraStage1Settings,
  type FaceLandmarks,
  type FrameTransform,
  type WhiteBalanceGains,
  clamp,
  lightStrengthFromSlider,
  skinStrengthFromSlider,
} from "./camera-face.js";

export const FRAME_PACKET_MAGIC = 0x52504b46; // "RPKF"
export const FRAME_PACKET_HEADER_LEN = 16;

export const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 v_uv;
void main() {
  vec2 p = POS[gl_VertexID];
  v_uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

/**
 * Natural confidence enhancement shader:
 * 1. Damped auto-framing crop (rule of thirds)
 * 2. Frequency Separation: edge-preserving low-frequency smoothing in skin/face mask
 *    + preserved high-frequency microtexture (pores stay natural, zero plastic blur)
 * 3. Virtual studio fill light + damped auto white balance + subtle S-curve contrast
 * 4. Optional soft background bokeh outside portrait oval
 * 5. Optional Before/After split preview (never applied to virtual camera output)
 */
export const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

uniform sampler2D u_tex;
uniform sampler2D u_bgTex;
uniform vec2 u_texel;
uniform vec2 u_cropOffset;
uniform float u_cropZoom;
uniform float u_skinStrength;
uniform float u_lightStrength;
uniform float u_bgBlur;
uniform int u_bgMode; // 0 = none, 1 = bokeh blur, 2 = studio preset, 3 = custom image
uniform float u_bgBlurStrength; // 0..1
uniform int u_bgPreset; // 0 = studio_slate, 1 = warm_office, 2 = nordic_light
uniform int u_hasBgImage; // 0 or 1
uniform vec3 u_wbGain;
uniform vec4 u_faceOval; // cx, cy, rx, ry in normalized coordinates
uniform vec4 u_leftEye;  // cx, cy, w, h
uniform vec4 u_rightEye; // cx, cy, w, h
uniform int u_compareMode; // 0 = after, 1 = before, 2 = split

in vec2 v_uv;
out vec4 fragColor;

vec2 framedUv(vec2 uv) {
  vec2 centered = (uv - 0.5) / max(u_cropZoom, 1.0) + 0.5 + u_cropOffset;
  return clamp(centered, vec2(0.001), vec2(0.999));
}

float skinProbability(vec3 rgb) {
  float y  = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
  float cb = 0.5 - 0.168736 * rgb.r - 0.331264 * rgb.g + 0.5 * rgb.b;
  float cr = 0.5 + 0.5 * rgb.r - 0.418688 * rgb.g - 0.081312 * rgb.b;
  float yMask = smoothstep(0.12, 0.22, y) * (1.0 - smoothstep(0.90, 0.98, y));
  float cbMask = smoothstep(0.28, 0.34, cb) * (1.0 - smoothstep(0.47, 0.53, cb));
  float crMask = smoothstep(0.50, 0.54, cr) * (1.0 - smoothstep(0.66, 0.72, cr));
  return yMask * cbMask * crMask;
}

float ellipseProtect(vec2 uv, vec2 center, vec2 radii) {
  vec2 d = (uv - center) / max(radii, vec2(0.015));
  return 1.0 - smoothstep(0.75, 1.25, length(d));
}

float featureProtectionMask(vec2 uv) {
  // Strictly protect eyes, eyebrows, and mouth/lips from skin smoothing.
  float leftEye = ellipseProtect(uv, u_leftEye.xy, vec2(u_leftEye.z * 0.75, u_leftEye.w * 0.9));
  float rightEye = ellipseProtect(uv, u_rightEye.xy, vec2(u_rightEye.z * 0.75, u_rightEye.w * 0.9));
  float leftBrow = ellipseProtect(uv, u_leftEye.xy - vec2(0.0, u_leftEye.w * 1.15), vec2(u_leftEye.z * 0.85, u_leftEye.w * 0.55));
  float rightBrow = ellipseProtect(uv, u_rightEye.xy - vec2(0.0, u_rightEye.w * 1.15), vec2(u_rightEye.z * 0.85, u_rightEye.w * 0.55));
  vec2 lipsCenter = vec2(u_faceOval.x, u_faceOval.y + u_faceOval.w * 0.42);
  float lips = ellipseProtect(uv, lipsCenter, vec2(u_faceOval.z * 0.44, u_faceOval.w * 0.22));
  return clamp(max(max(max(leftEye, rightEye), max(leftBrow, rightBrow)), lips), 0.0, 1.0);
}

float faceMask(vec2 uv) {
  vec2 d = (uv - u_faceOval.xy) / max(u_faceOval.zw, vec2(0.06));
  float dist = length(d);
  return 1.0 - smoothstep(0.75, 1.35, dist);
}

float portraitMask(vec2 uv) {
  // Head oval + soft torso ellipse below face for natural background replacement/blur
  vec2 headD = (uv - u_faceOval.xy) / max(u_faceOval.zw * vec2(1.42, 1.44), vec2(0.12));
  float head = 1.0 - smoothstep(0.78, 1.22, length(headD));
  vec2 torsoCenter = vec2(u_faceOval.x, min(0.98, u_faceOval.y + u_faceOval.w * 2.1));
  vec2 torsoD = (uv - torsoCenter) / max(vec2(u_faceOval.z * 2.65, u_faceOval.w * 1.9), vec2(0.22));
  float torso = 1.0 - smoothstep(0.74, 1.22, length(torsoD));
  return max(head, torso);
}

vec3 bilateralLowPass(vec2 uv, vec3 center) {
  const vec2 OFFSETS[8] = vec2[8](
    vec2( 1.0,  0.0), vec2(-1.0,  0.0),
    vec2( 0.0,  1.0), vec2( 0.0, -1.0),
    vec2( 0.7,  0.7), vec2(-0.7,  0.7),
    vec2( 0.7, -0.7), vec2(-0.7, -0.7)
  );
  vec3 acc = center * 2.0;
  float wSum = 2.0;
  float radius = 3.2;
  for (int i = 0; i < 8; i++) {
    vec3 s = texture(u_tex, clamp(uv + OFFSETS[i] * u_texel * radius, 0.001, 0.999)).rgb;
    float diff = length(s - center);
    float rangeW = exp(-(diff * diff) / 0.018);
    acc += s * rangeW;
    wSum += rangeW;
  }
  return acc / wSum;
}

vec3 softBackgroundBlur(vec2 uv, vec3 center, float strength) {
  const vec2 OFFSETS[8] = vec2[8](
    vec2( 1.0,  0.0), vec2(-1.0,  0.0),
    vec2( 0.0,  1.0), vec2( 0.0, -1.0),
    vec2( 0.7,  0.7), vec2(-0.7,  0.7),
    vec2( 0.7, -0.7), vec2(-0.7, -0.7)
  );
  vec3 acc = center;
  float scale = mix(0.55, 1.85, clamp(strength, 0.0, 1.0));
  float r1 = 4.0 * scale;
  float r2 = 8.5 * scale;
  for (int i = 0; i < 8; i++) {
    acc += texture(u_tex, clamp(uv + OFFSETS[i] * u_texel * r1, 0.001, 0.999)).rgb;
    acc += texture(u_tex, clamp(uv + OFFSETS[i] * u_texel * r2, 0.001, 0.999)).rgb * 0.65;
  }
  return acc / (1.0 + 8.0 * 1.65);
}

vec3 studioPresetColor(vec2 uv, int preset) {
  float radial = length((uv - vec2(0.5, 0.42)) * vec2(1.25, 1.0));
  float glow = exp(-radial * radial * 2.2);
  if (preset == 1) {
    // warm_office: cozy bokeh study
    vec3 base = mix(vec3(0.24, 0.21, 0.19), vec3(0.14, 0.12, 0.11), uv.y);
    float lamp = exp(-length((uv - vec2(0.80, 0.28)) * vec2(2.6, 1.6)) * 3.0);
    return clamp(base + vec3(0.32, 0.24, 0.14) * lamp + vec3(0.08, 0.06, 0.04) * glow, 0.0, 1.0);
  }
  if (preset == 2) {
    // nordic_light: airy daylight wall
    vec3 base = mix(vec3(0.91, 0.93, 0.95), vec3(0.80, 0.83, 0.87), uv.y);
    float windowGlow = exp(-length((uv - vec2(0.20, 0.28)) * vec2(2.0, 1.4)) * 2.2);
    return clamp(base + vec3(0.07, 0.08, 0.09) * windowGlow, 0.0, 1.0);
  }
  // studio_slate (default)
  vec3 base = mix(vec3(0.15, 0.18, 0.25), vec3(0.08, 0.09, 0.13), uv.y);
  return clamp(base + vec3(0.11, 0.16, 0.25) * glow, 0.0, 1.0);
}

void main() {
  vec2 uv = framedUv(v_uv);
  vec3 original = texture(u_tex, uv).rgb;

  if (u_compareMode == 1 || (u_compareMode == 2 && v_uv.x < 0.498)) {
    fragColor = vec4(original, 1.0);
    return;
  }
  if (u_compareMode == 2 && abs(v_uv.x - 0.5) <= 0.002) {
    fragColor = vec4(0.85, 0.92, 1.0, 1.0);
    return;
  }

  vec3 color = original;

  // 1. Frequency Separation in skin/face region (preserves pores & strictly excludes eyes/brows/lips)
  if (u_skinStrength > 0.005) {
    float fMask = faceMask(uv) * (1.0 - featureProtectionMask(uv));
    float sMask = skinProbability(original) * fMask;
    if (sMask > 0.01) {
      vec3 lowFreq = bilateralLowPass(uv, original);
      vec3 highFreq = original - lowFreq;
      // Preserve 82% of fine high-frequency detail so skin never turns waxy
      vec3 recombined = mix(original, lowFreq + highFreq * 0.82, sMask * u_skinStrength);
      color = clamp(recombined, 0.0, 1.0);
    }
  }

  // 2. Virtual studio fill light + damped auto white balance + subtle S-curve
  if (u_lightStrength > 0.005) {
    vec3 wb = clamp(color * mix(vec3(1.0), u_wbGain, u_lightStrength * 0.85), 0.0, 1.0);
    float luma = dot(wb, vec3(0.299, 0.587, 0.114));
    float fWeight = 0.45 + 0.55 * faceMask(uv);
    float shadowLift = pow(1.0 - luma, 2.2) * u_lightStrength * 0.28 * fWeight;
    vec3 lit = clamp(wb + vec3(shadowLift), 0.0, 1.0);
    // Gentle S-curve contrast around midtones
    vec3 sCurve = lit * lit * (3.0 - 2.0 * lit);
    color = mix(lit, sCurve, u_lightStrength * 0.18);
  }

  // 3. Stage 1 Background modes: blur / studio preset / custom image
  int effectiveBgMode = u_bgMode;
  if (effectiveBgMode == 0 && u_bgBlur > 0.5) {
    effectiveBgMode = 1;
  }
  if (effectiveBgMode > 0) {
    float pMask = portraitMask(uv);
    if (pMask < 0.995) {
      vec3 bg = color;
      if (effectiveBgMode == 1) {
        bg = softBackgroundBlur(uv, color, u_bgBlurStrength);
      } else if (effectiveBgMode == 2) {
        bg = studioPresetColor(v_uv, u_bgPreset);
      } else if (effectiveBgMode == 3) {
        bg = u_hasBgImage == 1 ? texture(u_bgTex, v_uv).rgb : studioPresetColor(v_uv, u_bgPreset);
      }
      color = mix(bg, color, pMask);
    }
  }

  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

export interface RenderParams {
  settings: CameraEnhancementSettings;
  stage1?: CameraStage1Settings;
  landmarks: FaceLandmarks;
  transform: FrameTransform;
  wbGains: WhiteBalanceGains;
  applyCompareMode: boolean;
}

/**
 * Packs an RGBA frame into the binary packet expected by Rust `camera_push_frame`
 * (16-byte little-endian header + raw pixel payload).
 */
export function packRgbaFramePacket(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  outBuffer?: Uint8Array,
): Uint8Array {
  const payloadLen = width * height * 4;
  const totalLen = FRAME_PACKET_HEADER_LEN + payloadLen;
  const packet = outBuffer && outBuffer.byteLength === totalLen ? outBuffer : new Uint8Array(totalLen);
  const view = new DataView(packet.buffer, packet.byteOffset, FRAME_PACKET_HEADER_LEN);
  view.setUint32(0, FRAME_PACKET_MAGIC, true);
  view.setUint32(4, width, true);
  view.setUint32(8, height, true);
  packet[12] = 0; // InputFrameFormat::Rgba
  packet[13] = 0;
  packet[14] = 0;
  packet[15] = 0;
  packet.set(rgba.subarray(0, payloadLen), FRAME_PACKET_HEADER_LEN);
  return packet;
}

export class CameraGpuProcessor {
  readonly width: number;
  readonly height: number;
  readonly backend: "webgl2" | "canvas2d";
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private texture: WebGLTexture | null = null;
  private bgTexture: WebGLTexture | null = null;
  private hasBgTexture = false;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private readbackBuffer: Uint8Array;
  private tempRow: Uint8Array;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, width: number, height: number) {
    this.canvas = canvas;
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this.readbackBuffer = new Uint8Array(width * height * 4);
    this.tempRow = new Uint8Array(width * 4);

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: "low-power",
    });

    if (gl && this.initWebGl(gl)) {
      this.gl = gl;
      this.backend = "webgl2";
    } else if (!gl) {
      // Only request a 2D context if the canvas was not already bound to a WebGL2 context.
      this.ctx2d = canvas.getContext("2d", { willReadFrequently: true });
      this.backend = "canvas2d";
    } else {
      this.backend = "webgl2";
    }
  }

  private initWebGl(gl: WebGL2RenderingContext): boolean {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return false;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return false;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return false;
    }

    const texture = gl.createTexture();
    if (!texture) {
      gl.deleteProgram(program);
      return false;
    }

    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.program = program;
    this.texture = texture;
    for (const name of [
      "u_tex",
      "u_bgTex",
      "u_texel",
      "u_cropOffset",
      "u_cropZoom",
      "u_skinStrength",
      "u_lightStrength",
      "u_bgBlur",
      "u_bgMode",
      "u_bgBlurStrength",
      "u_bgPreset",
      "u_hasBgImage",
      "u_wbGain",
      "u_faceOval",
      "u_leftEye",
      "u_rightEye",
      "u_compareMode",
    ]) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }
    return true;
  }

  setCustomBackgroundImage(source: TexImageSource | null): void {
    if (this.disposed || !this.gl) return;
    const gl = this.gl;
    if (!source) {
      this.hasBgTexture = false;
      return;
    }
    if (!this.bgTexture) {
      this.bgTexture = gl.createTexture();
      if (!this.bgTexture) return;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bgTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    } else {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bgTexture);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    this.hasBgTexture = true;
  }

  render(source: TexImageSource, params: RenderParams): void {
    if (this.disposed) return;
    if (this.gl && this.program && this.texture) {
      const gl = this.gl;
      gl.viewport(0, 0, this.width, this.height);
      gl.useProgram(this.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

      gl.uniform1i(this.uniforms.u_tex, 0);
      if (this.hasBgTexture && this.bgTexture) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.bgTexture);
        gl.uniform1i(this.uniforms.u_bgTex, 1);
      } else {
        gl.uniform1i(this.uniforms.u_bgTex, 0);
      }
      gl.uniform2f(this.uniforms.u_texel, 1 / this.width, 1 / this.height);
      gl.uniform2f(this.uniforms.u_cropOffset, params.transform.offsetX, params.transform.offsetY);
      gl.uniform1f(this.uniforms.u_cropZoom, params.transform.zoom);
      gl.uniform1f(this.uniforms.u_skinStrength, skinStrengthFromSlider(params.settings.skin));
      gl.uniform1f(this.uniforms.u_lightStrength, lightStrengthFromSlider(params.settings.light));
      const bgModeStr = params.stage1?.backgroundMode ?? (params.settings.backgroundBlur ? "blur" : "none");
      const bgModeCode =
        bgModeStr === "blur" ? 1 : bgModeStr === "preset" ? 2 : bgModeStr === "image" ? 3 : 0;
      const bgPresetCode =
        params.stage1?.backgroundPreset === "warm_office"
          ? 1
          : params.stage1?.backgroundPreset === "nordic_light"
            ? 2
            : 0;
      const blurStrength = clamp((params.stage1?.backgroundBlurStrength ?? 55) / 100, 0, 1);
      gl.uniform1f(this.uniforms.u_bgBlur, params.settings.backgroundBlur ? 1 : 0);
      gl.uniform1i(this.uniforms.u_bgMode, bgModeCode);
      gl.uniform1f(this.uniforms.u_bgBlurStrength, blurStrength);
      gl.uniform1i(this.uniforms.u_bgPreset, bgPresetCode);
      gl.uniform1i(this.uniforms.u_hasBgImage, this.hasBgTexture ? 1 : 0);
      gl.uniform3f(this.uniforms.u_wbGain, params.wbGains.r, params.wbGains.g, params.wbGains.b);
      gl.uniform4f(
        this.uniforms.u_faceOval,
        params.landmarks.cx,
        params.landmarks.cy,
        params.landmarks.radiusX,
        params.landmarks.radiusY,
      );
      gl.uniform4f(
        this.uniforms.u_leftEye,
        params.landmarks.leftEye.cx,
        params.landmarks.leftEye.cy,
        params.landmarks.leftEye.w,
        params.landmarks.leftEye.h,
      );
      gl.uniform4f(
        this.uniforms.u_rightEye,
        params.landmarks.rightEye.cx,
        params.landmarks.rightEye.cy,
        params.landmarks.rightEye.w,
        params.landmarks.rightEye.h,
      );
      const compareCode = !params.applyCompareMode
        ? 0
        : params.settings.compareMode === "before"
          ? 1
          : params.settings.compareMode === "split"
            ? 2
            : 0;
      gl.uniform1i(this.uniforms.u_compareMode, compareCode);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return;
    }

    // Canvas2D graceful fallback
    if (this.ctx2d) {
      const ctx = this.ctx2d;
      const src = source as { videoWidth?: number; videoHeight?: number; width?: number; height?: number };
      const srcW = src.videoWidth || src.width || this.width;
      const srcH = src.videoHeight || src.height || this.height;
      const zoom = Math.max(1, params.transform.zoom);
      const sw = srcW / zoom;
      const sh = srcH / zoom;
      const sx = Math.min(Math.max(0, (srcW - sw) * 0.5 + params.transform.offsetX * srcW), Math.max(0, srcW - sw));
      const sy = Math.min(Math.max(0, (srcH - sh) * 0.5 + params.transform.offsetY * srcH), Math.max(0, srcH - sh));

      const mode = params.applyCompareMode ? params.settings.compareMode : "after";
      const light = lightStrengthFromSlider(params.settings.light);
      const enhancedFilter =
        light > 0.05
          ? `brightness(${(1 + light * 0.14).toFixed(2)}) contrast(${(1 + light * 0.06).toFixed(2)})`
          : "none";

      ctx.save();
      if (mode === "before") {
        ctx.filter = "none";
        ctx.drawImage(source as CanvasImageSource, sx, sy, sw, sh, 0, 0, this.width, this.height);
      } else if (mode === "split") {
        const half = Math.floor(this.width / 2);
        // Left half: raw
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, half, this.height);
        ctx.clip();
        ctx.filter = "none";
        ctx.drawImage(source as CanvasImageSource, sx, sy, sw, sh, 0, 0, this.width, this.height);
        ctx.restore();
        // Right half: enhanced
        ctx.save();
        ctx.beginPath();
        ctx.rect(half, 0, this.width - half, this.height);
        ctx.clip();
        ctx.filter = enhancedFilter;
        ctx.drawImage(source as CanvasImageSource, sx, sy, sw, sh, 0, 0, this.width, this.height);
        ctx.restore();
        // Split divider line
        ctx.fillStyle = "rgba(216, 235, 255, 0.9)";
        ctx.fillRect(half - 1, 0, 2, this.height);
      } else {
        ctx.filter = enhancedFilter;
        ctx.drawImage(source as CanvasImageSource, sx, sy, sw, sh, 0, 0, this.width, this.height);
      }
      ctx.restore();
    }
  }

  /**
   * Reads the rendered RGBA pixels top-down (ready for Eye Contact and Rust V4L2 sink).
   */
  readRgbaTopDown(): Uint8Array {
    if (this.gl) {
      this.gl.readPixels(0, 0, this.width, this.height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, this.readbackBuffer);
      // WebGL readPixels is bottom-up; flip rows in-place for top-down V4L2 output.
      const rowBytes = this.width * 4;
      const half = this.height >> 1;
      for (let y = 0; y < half; y++) {
        const topOff = y * rowBytes;
        const botOff = (this.height - 1 - y) * rowBytes;
        this.tempRow.set(this.readbackBuffer.subarray(topOff, topOff + rowBytes));
        this.readbackBuffer.copyWithin(topOff, botOff, botOff + rowBytes);
        this.readbackBuffer.set(this.tempRow, botOff);
      }
      return this.readbackBuffer;
    }
    if (this.ctx2d) {
      const img = this.ctx2d.getImageData(0, 0, this.width, this.height);
      this.readbackBuffer.set(img.data);
      return this.readbackBuffer;
    }
    return this.readbackBuffer;
  }

  dispose(loseContext = true): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.gl) {
      if (this.texture) this.gl.deleteTexture(this.texture);
      if (this.bgTexture) this.gl.deleteTexture(this.bgTexture);
      if (this.program) this.gl.deleteProgram(this.program);
      if (loseContext) {
        this.gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
      this.gl = null;
    }
    this.texture = null;
    this.bgTexture = null;
    this.hasBgTexture = false;
    this.program = null;
    this.ctx2d = null;
  }
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}
