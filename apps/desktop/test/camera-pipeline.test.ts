import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AutoFramer,
  DEFAULT_CAMERA_SETTINGS,
  DEFAULT_CAMERA_STAGE1_SETTINGS,
  DEFAULT_FACE_LANDMARKS,
  MAX_LIGHT_STRENGTH,
  MAX_SKIN_STRENGTH,
  RULE_OF_THIRDS_EYE_Y,
  estimateFaceLandmarks,
  estimateWhiteBalanceGains,
  lightStrengthFromSlider,
  normalizeCameraSettings,
  normalizeCameraStage1Settings,
  skinStrengthFromSlider,
  transformLandmarksForAutoFrame,
} from "../frontend/camera-face.js";
import {
  CameraGpuProcessor,
  FRAGMENT_SHADER_SOURCE,
  FRAME_PACKET_HEADER_LEN,
  FRAME_PACKET_MAGIC,
  packRgbaFramePacket,
} from "../frontend/camera-shader.js";
import {
  EYE_BUDGET_MS,
  EYE_CROP_HEIGHT,
  EYE_CROP_WIDTH,
  EYE_OVER_BUDGET_LIMIT,
  EyeContactBudgetGuard,
  EyeContactController,
  computeEyeContactGuard,
  extractEyeCropRgba,
  featherBlendEyeCrop,
  redirectEyeGazeLocal,
} from "../frontend/camera-eye-contact.js";

function readDesktopFile(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

function createSyntheticFaceFrame(width: number, height: number, options?: { occluded?: boolean; pupilOffsetX?: number }): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  // Neutral dark slate background
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 42;
    rgba[i * 4 + 1] = 46;
    rgba[i * 4 + 2] = 56;
    rgba[i * 4 + 3] = 255;
  }

  const cx = width * 0.56;
  const cy = height * 0.50;
  const rx = width * 0.14;
  const ry = height * 0.24;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) {
        const idx = (y * width + x) * 4;
        // Natural warm skin tone (R=198, G=148, B=118)
        rgba[idx] = 198;
        rgba[idx + 1] = 148;
        rgba[idx + 2] = 118;
      }
    }
  }

  if (!options?.occluded) {
    const eyeY = Math.round(cy - ry * 0.24);
    const leftEyeX = Math.round(cx - rx * 0.42);
    const rightEyeX = Math.round(cx + rx * 0.42);
    const pupilShift = options?.pupilOffsetX ?? 0;

    for (const ex of [leftEyeX, rightEyeX]) {
      // Bright sclera oval
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -6; dx <= 6; dx++) {
          const px = ex + dx;
          const py = eyeY + dy;
          if (px >= 0 && px < width && py >= 0 && py < height) {
            const idx = (py * width + px) * 4;
            rgba[idx] = 225;
            rgba[idx + 1] = 222;
            rgba[idx + 2] = 218;
          }
        }
      }
      // Dark iris/pupil cluster
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const px = ex + dx + pupilShift;
          const py = eyeY + dy;
          if (px >= 0 && px < width && py >= 0 && py < height) {
            const idx = (py * width + px) * 4;
            rgba[idx] = 26;
            rgba[idx + 1] = 24;
            rgba[idx + 2] = 28;
          }
        }
      }
    }
  }

  return rgba;
}

describe("Stage 1: Rust v4l2loopback backend, binary IPC packet & setup script", () => {
  it("packs RGBA frames with the exact 16-byte header expected by camera.rs", () => {
    const width = 4;
    const height = 2;
    const rgba = new Uint8Array(width * height * 4).fill(180);
    const packet = packRgbaFramePacket(rgba, width, height);

    expect(packet.byteLength).toBe(FRAME_PACKET_HEADER_LEN + rgba.byteLength);
    const view = new DataView(packet.buffer, packet.byteOffset, FRAME_PACKET_HEADER_LEN);
    expect(view.getUint32(0, true)).toBe(FRAME_PACKET_MAGIC);
    expect(view.getUint32(4, true)).toBe(width);
    expect(view.getUint32(8, true)).toBe(height);
    expect(packet[12]).toBe(0);
    expect(packet[FRAME_PACKET_HEADER_LEN]).toBe(180);
  });

  it("wires camera module, Tauri commands, RAII exit cleanup, and Linux setup script", () => {
    const cameraRs = `${readDesktopFile("src/camera/mod.rs")}\n${readDesktopFile("src/camera/linux_v4l2.rs")}`;
    expect(cameraRs).toContain("pub trait FrameSink");
    expect(cameraRs).toContain("V4L2_PIX_FMT_YUV420");
    expect(cameraRs).toContain("V4L2_PIX_FMT_NV12");
    expect(cameraRs).toContain("impl Drop for ActiveSession");
    expect(cameraRs).toContain("libc::O_NONBLOCK");
    expect(cameraRs).toContain("negotiated.pixelformat != expected_fourcc");
    expect(cameraRs).toContain('card_label=\\"HD USB Camera\\"');

    const mainRs = readDesktopFile("src/main.rs");
    expect(mainRs).toContain("mod camera;");
    expect(mainRs).toContain(".manage(camera::Host::new())");
    expect(mainRs).toContain("camera_status");
    expect(mainRs).toContain("camera_setup");
    expect(mainRs).toContain("camera_start");
    expect(mainRs).toContain("camera_push_frame");
    expect(mainRs).toContain("camera_stop");
    expect(mainRs).toContain("app.state::<camera::Host>().close();");

    const script = readDesktopFile("packaging/setup-v4l2loopback.sh");
    expect(script).toContain("/etc/modules-load.d/replika-v4l2loopback.conf");
    expect(script).toContain("/etc/modprobe.d/replika-v4l2loopback.conf");
    expect(script).toContain("/etc/udev/rules.d/70-replika-camera.rules");
    expect(script).toContain('TAG+="uaccess"');
    expect(script).toContain("exclusive_caps=1");
    expect(script).toContain("if ! modprobe -r v4l2loopback; then");
  });
});

describe("Stage 2: Natural enhancement shader, face landmarks & damped auto-framing", () => {
  it("clamps enhancement sliders to safe natural ceilings", () => {
    const normalized = normalizeCameraSettings({ skin: 999, light: -10, autoFraming: 120, compareMode: "split" });
    expect(normalized).toEqual({
      skin: 100,
      light: 0,
      autoFraming: 100,
      backgroundBlur: false,
      eyeContact: false,
      compareMode: "split",
    });
    expect(skinStrengthFromSlider(100)).toBeLessThanOrEqual(MAX_SKIN_STRENGTH);
    expect(lightStrengthFromSlider(100)).toBeLessThanOrEqual(MAX_LIGHT_STRENGTH);
    expect(DEFAULT_CAMERA_SETTINGS.skin).toBeGreaterThan(0);
    expect(FRAGMENT_SHADER_SOURCE).toContain("highFreq");
    expect(FRAGMENT_SHADER_SOURCE).toContain("shadowLift");
    expect(FRAGMENT_SHADER_SOURCE).toContain("u_compareMode");
  });

  it("detects face center, eye openness, occlusion, and damped white balance", () => {
    const openFrame = createSyntheticFaceFrame(160, 90);
    const landmarks = estimateFaceLandmarks(openFrame, 160, 90, DEFAULT_FACE_LANDMARKS);
    expect(landmarks.detected).toBe(true);
    expect(landmarks.cx).toBeGreaterThan(0.45);
    expect(landmarks.cx).toBeLessThan(0.68);
    expect(landmarks.occluded).toBe(false);
    expect(landmarks.leftEye.openness).toBeGreaterThan(0.35);

    const occludedFrame = createSyntheticFaceFrame(160, 90, { occluded: true });
    const occluded = estimateFaceLandmarks(occludedFrame, 160, 90, landmarks);
    expect(occluded.occluded).toBe(true);

    const wb = estimateWhiteBalanceGains(openFrame, 160, 90);
    expect(wb.r).toBeGreaterThanOrEqual(0.88);
    expect(wb.r).toBeLessThanOrEqual(1.16);
  });

  it("smoothly damps auto-framing toward rule-of-thirds without abrupt jumps", () => {
    const framer = new AutoFramer();
    const offCenter = {
      ...DEFAULT_FACE_LANDMARKS,
      detected: true,
      confidence: 0.9,
      cx: 0.65,
      eyeLineY: RULE_OF_THIRDS_EYE_Y + 0.12,
      radiusY: 0.18,
    };

    const step1 = framer.update(offCenter, 80, 1 / 30);
    expect(step1.offsetX).toBeGreaterThan(0);
    expect(step1.offsetX).toBeLessThan(0.05); // damped, never jumps immediately

    let latest = step1;
    for (let i = 0; i < 40; i++) {
      latest = framer.update(offCenter, 80, 1 / 30);
    }
    expect(latest.offsetX).toBeGreaterThan(step1.offsetX);
    expect(latest.offsetY).toBeGreaterThan(0);
    expect(latest.zoom).toBeGreaterThan(1.02);
  });

  it("maps landmarks into auto-framed coordinates accurately (exact inverse of shader framedUv)", () => {
    const transform = { offsetX: 0.08, offsetY: -0.04, zoom: 1.2 };
    const raw = {
      ...DEFAULT_FACE_LANDMARKS,
      detected: true,
      cx: 0.58,
      cy: 0.46,
      leftEye: { cx: 0.52, cy: 0.40, w: 0.08, h: 0.06, openness: 0.9 },
      rightEye: { cx: 0.64, cy: 0.40, w: 0.08, h: 0.06, openness: 0.9 },
    };
    const mapped = transformLandmarksForAutoFrame(raw, transform);
    // Shader framedUv(mapped.cx) should recover raw.cx: (mapped - 0.5) / zoom + 0.5 + offset === raw
    const recoveredCx = (mapped.cx - 0.5) / transform.zoom + 0.5 + transform.offsetX;
    const recoveredEyeX = (mapped.leftEye.cx - 0.5) / transform.zoom + 0.5 + transform.offsetX;
    expect(recoveredCx).toBeCloseTo(raw.cx, 5);
    expect(recoveredEyeX).toBeCloseTo(raw.leftEye.cx, 5);
    expect(mapped.leftEye.w).toBeCloseTo(raw.leftEye.w * transform.zoom, 5);
  });

  it("preserves WebGL2 context on reusable preview canvas when dispose(false) is called", () => {
    let lostCount = 0;
    let deletedTextures = 0;
    let deletedPrograms = 0;
    const fakeGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      TEXTURE_2D: 5,
      TEXTURE_WRAP_S: 6,
      TEXTURE_WRAP_T: 7,
      TEXTURE_MIN_FILTER: 8,
      TEXTURE_MAG_FILTER: 9,
      CLAMP_TO_EDGE: 10,
      LINEAR: 11,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      deleteProgram: () => { deletedPrograms++; },
      createTexture: () => ({}),
      bindTexture: () => {},
      texParameteri: () => {},
      deleteTexture: () => { deletedTextures++; },
      getUniformLocation: () => ({}),
      getExtension: () => ({ loseContext: () => { lostCount++; } }),
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === "webgl2" ? fakeGl : null),
    } as unknown as HTMLCanvasElement;

    const preview = new CameraGpuProcessor(fakeCanvas, 320, 180);
    expect(preview.backend).toBe("webgl2");
    preview.dispose(false);
    expect(deletedTextures).toBe(1);
    expect(deletedPrograms).toBe(1);
    expect(lostCount).toBe(0);

    const output = new CameraGpuProcessor(fakeCanvas, 320, 180);
    output.dispose(true);
    expect(lostCount).toBe(1);
  });
});

describe("Stage 3: Eye Contact crop, local gaze redirection, guards & budget fallback", () => {
  it("attenuates Eye Contact during blink, head turn (> 28 deg), and occlusion", () => {
    const good = {
      ...DEFAULT_FACE_LANDMARKS,
      detected: true,
      confidence: 0.9,
      yawDeg: 5,
      pitchDeg: 4,
      occluded: false,
      leftEye: { ...DEFAULT_FACE_LANDMARKS.leftEye, openness: 0.85 },
      rightEye: { ...DEFAULT_FACE_LANDMARKS.rightEye, openness: 0.85 },
    };
    expect(computeEyeContactGuard(good)).toEqual({ strength: 1, reason: "active" });

    const blinking = {
      ...good,
      leftEye: { ...good.leftEye, openness: 0.15 },
    };
    expect(computeEyeContactGuard(blinking)).toEqual({ strength: 0, reason: "blink" });

    const turned = { ...good, yawDeg: 30 };
    expect(computeEyeContactGuard(turned)).toEqual({ strength: 0, reason: "head-turn" });

    const occluded = { ...good, occluded: true };
    expect(computeEyeContactGuard(occluded)).toEqual({ strength: 0, reason: "occluded" });
  });

  it("extracts 128x64 eye crop, redirects off-center iris, preserves specular glint, and feather-blends", () => {
    const frame = createSyntheticFaceFrame(320, 180, { pupilOffsetX: 4 });
    const eyeBox = { cx: 0.56 - 0.14 * 0.42, cy: 0.50 - 0.24 * 0.24, w: 0.10, h: 0.08, openness: 0.9 };
    const { crop, rect } = extractEyeCropRgba(frame, 320, 180, eyeBox);
    expect(crop.byteLength).toBe(EYE_CROP_WIDTH * EYE_CROP_HEIGHT * 4);

    // Add a bright corneal specular highlight (250, 250, 250) near center
    const glintIdx = (Math.floor(EYE_CROP_HEIGHT * 0.48) * EYE_CROP_WIDTH + Math.floor(EYE_CROP_WIDTH * 0.52)) * 4;
    crop[glintIdx] = 250;
    crop[glintIdx + 1] = 250;
    crop[glintIdx + 2] = 250;

    const redirected = redirectEyeGazeLocal(crop, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, 1);
    expect(redirected.byteLength).toBe(crop.byteLength);
    // Verify the off-center dark iris centroid actually moved closer to center (width/2)
    const darkCentroidX = (buf: Uint8Array) => {
      let sx = 0;
      let sw = 0;
      for (let y = 14; y < EYE_CROP_HEIGHT - 14; y++) {
        for (let x = 24; x < EYE_CROP_WIDTH - 24; x++) {
          const idx = (y * EYE_CROP_WIDTH + x) * 4;
          const luma = 0.299 * buf[idx] + 0.587 * buf[idx + 1] + 0.114 * buf[idx + 2];
          if (luma < 85) {
            const w = 85 - luma;
            sx += x * w;
            sw += w;
          }
        }
      }
      return sx / Math.max(sw, 1);
    };
    const center = EYE_CROP_WIDTH * 0.5;
    expect(Math.abs(darkCentroidX(redirected) - center)).toBeLessThan(Math.abs(darkCentroidX(crop) - center));
    // Specular glint must be preserved
    expect(redirected[glintIdx]).toBeGreaterThanOrEqual(250);

    // Corner pixel outside the eye rect must stay untouched after feather-blending
    const cornerBefore = frame[0];
    featherBlendEyeCrop(frame, 320, 180, rect, redirected, EYE_CROP_WIDTH, EYE_CROP_HEIGHT, 1);
    expect(frame[0]).toBe(cornerBefore);
  });

  it("EyeContactController processes frames synchronously when Worker is unavailable and clears state on blink", () => {
    const controller = new EyeContactController();
    const frame = createSyntheticFaceFrame(320, 180, { pupilOffsetX: 4 });
    const openLandmarks = {
      ...DEFAULT_FACE_LANDMARKS,
      detected: true,
      confidence: 0.9,
      leftEye: { cx: 0.56 - 0.14 * 0.42, cy: 0.50 - 0.24 * 0.24, w: 0.10, h: 0.08, openness: 0.9 },
      rightEye: { cx: 0.56 + 0.14 * 0.42, cy: 0.50 - 0.24 * 0.24, w: 0.10, h: 0.08, openness: 0.9 },
    };

    const activeStats = controller.processFrame(frame, 320, 180, openLandmarks, true);
    expect(activeStats.active).toBe(true);
    expect(activeStats.guardReason).toBe("active");

    const blinkStats = controller.processFrame(
      frame,
      320,
      180,
      { ...openLandmarks, leftEye: { ...openLandmarks.leftEye, openness: 0.1 } },
      true,
    );
    expect(blinkStats.active).toBe(false);
    expect(blinkStats.guardReason).toBe("blink");
    controller.dispose();
  });

  it("trips automatic fallback to Stage 2 when inference exceeds 33 ms frame budget", () => {
    const guard = new EyeContactBudgetGuard();
    for (let i = 0; i < EYE_OVER_BUDGET_LIMIT - 1; i++) {
      expect(guard.record(EYE_BUDGET_MS + 5)).toBe(true);
      expect(guard.isTripped()).toBe(false);
    }
    expect(guard.record(EYE_BUDGET_MS + 5)).toBe(false);
    expect(guard.isTripped()).toBe(true);

    guard.reset();
    expect(guard.isTripped()).toBe(false);
    expect(guard.record(12)).toBe(true);
  });
});

describe("Stage 4: Tauri CSP, .deb packaging recommends & desktop UI controls", () => {
  it("keeps CSP strict while enabling local worker/media and recommends v4l2loopback packages", () => {
    const conf = JSON.parse(readDesktopFile("tauri.conf.json"));
    const csp: string = conf.app.security.csp;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("connect-src ipc: http://ipc.localhost");
    expect(csp).not.toContain("https:");
    expect(conf.bundle.linux.deb.recommends).toEqual(
      expect.arrayContaining(["v4l2loopback-dkms", "v4l2loopback-utils"]),
    );
  });

  it("renders all required camera controls, Before/After switcher, and diagnostics in index.html", () => {
    const html = readDesktopFile("frontend/index.html");
    for (const id of [
      "camera-heading",
      "camera-input-device",
      "camera-vcam-status",
      "camera-preview",
      "camera-toggle",
      "camera-skin",
      "camera-light",
      "camera-framing",
      "camera-bg-blur",
      "camera-eye-contact",
      "camera-diagnostics",
      "camera-setup-command",
    ]) {
      expect(html.match(new RegExp(`id="${id}"`, "g")), id).toHaveLength(1);
    }
    expect(html).toContain('data-camera-compare="before"');
    expect(html).toContain('data-camera-compare="after"');
    expect(html).toContain('data-camera-compare="split"');
  });
});

describe("Stage 1 High Quality: ONNX sidecar, YUYV, multiplatform drivers & background modes", () => {
  it("normalizes Stage 1 engine, background modes, presets, and blur strength", () => {
    expect(normalizeCameraStage1Settings(undefined)).toEqual(DEFAULT_CAMERA_STAGE1_SETTINGS);
    expect(
      normalizeCameraStage1Settings({
        engine: "webgl2",
        backgroundMode: "preset",
        backgroundBlurStrength: 180,
        backgroundPreset: "nordic_light",
        preferredProvider: "dml",
      }),
    ).toEqual({
      engine: "webgl2",
      backgroundMode: "preset",
      backgroundBlurStrength: 100,
      backgroundPreset: "nordic_light",
      preferredProvider: "directml",
    });
    expect(
      normalizeCameraStage1Settings({
        engine: "invalid",
        backgroundMode: "unknown",
        backgroundBlurStrength: -25,
        backgroundPreset: "bad",
        preferredProvider: "bad",
      }),
    ).toEqual({
      engine: "onnxSidecar",
      backgroundMode: "none",
      backgroundBlurStrength: 0,
      backgroundPreset: "studio_slate",
      preferredProvider: "auto",
    });
  });

  it("includes eye/brow/lip feature protection and 4 background modes in WebGL2 fallback shader", () => {
    expect(FRAGMENT_SHADER_SOURCE).toContain("featureProtectionMask");
    expect(FRAGMENT_SHADER_SOURCE).toContain("uniform int u_bgMode");
    expect(FRAGMENT_SHADER_SOURCE).toContain("uniform int u_bgPreset");
    expect(FRAGMENT_SHADER_SOURCE).toContain("uniform sampler2D u_bgTex");
    expect(FRAGMENT_SHADER_SOURCE).toContain("studioPresetColor");
  });

  it("wires YUYV, OBS bridge, ONNX sidecar Tauri commands, UI controls, and Windows/macOS driver sources", () => {
    const html = readDesktopFile("frontend/index.html");
    for (const id of [
      "camera-engine",
      "camera-provider-status",
      "camera-bg-mode",
      "camera-bg-blur-strength",
      "camera-bg-preset",
      "camera-bg-file",
      "camera-bg-clear",
    ]) {
      expect(html.match(new RegExp(`id="${id}"`, "g")), id).toHaveLength(1);
    }

    const modRs = readDesktopFile("src/camera/mod.rs");
    const v4l2Rs = readDesktopFile("src/camera/linux_v4l2.rs");
    const mainRs = readDesktopFile("src/main.rs");
    expect(modRs).toContain("pub fn rgba_to_yuyv");
    expect(modRs).toContain("ObsVirtualCam");
    expect(v4l2Rs).toContain("V4L2_PIX_FMT_YUYV");
    expect(mainRs).toContain("camera_configure");
    expect(mainRs).toContain("camera_set_background_image");
    expect(mainRs).toContain("camera_sidecar_preview");

    const winDriver = readDesktopFile("platform/windows/DirectShowFilter.cpp");
    const winShm = readDesktopFile("platform/windows/ShmReader.h");
    const macShm = readDesktopFile("platform/macos/ShmReader.swift");
    const macStream = readDesktopFile("platform/macos/StreamSource.swift");
    const pyWorker = readDesktopFile("camera-worker/main.py");
    expect(winDriver).toContain("CLSID_VideoInputDeviceCategory");
    expect(winShm).toContain("Local\\\\ReplikaVirtualCameraNV12");
    expect(winShm).toContain("memory_order_acquire");
    expect(macShm).toContain("replika-vcam-nv12.shm");
    expect(macShm).toContain("group.local.replika.desktop");
    expect(macShm).toContain("OSMemoryBarrier");
    expect(macStream).toContain("CMIOExtensionStreamSource");
    expect(pyWorker).toContain("pack_rpkf_rgba");
  });
});
