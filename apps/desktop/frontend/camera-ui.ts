import {
  AutoFramer,
  type CameraBackgroundMode,
  type CameraEngineMode,
  type CameraEnhancementSettings,
  type CameraStage1Settings,
  type CameraStudioPreset,
  DEFAULT_CAMERA_SETTINGS,
  DEFAULT_CAMERA_STAGE1_SETTINGS,
  DEFAULT_FACE_LANDMARKS,
  DEFAULT_WB_GAINS,
  type FaceLandmarks,
  type PreviewCompareMode,
  type WhiteBalanceGains,
  estimateFaceLandmarks,
  estimateWhiteBalanceGains,
  normalizeCameraSettings,
  normalizeCameraStage1Settings,
  transformLandmarksForAutoFrame,
} from "./camera-face.js";
import { CameraGpuProcessor, packRgbaFramePacket } from "./camera-shader.js";
import { EyeContactController, type EyeContactStats } from "./camera-eye-contact.js";

const CAMERA_PREFS_KEY = "replika.camera.v1";
const OUTPUT_WIDTH = 1280;
const OUTPUT_HEIGHT = 720;
const TARGET_FPS = 30;
const ANALYSIS_WIDTH = 160;
const ANALYSIS_HEIGHT = 90;
const PREVIEW_WIDTH = 320;
const PREVIEW_HEIGHT = 180;
const MAX_CONSECUTIVE_PUSH_ERRORS = 5;
const MAX_BG_IMAGE_BYTES = 10 * 1024 * 1024;

export interface CameraDeviceInfo {
  path: string;
  name: string;
  driver: string;
  isVirtual: boolean;
  canCapture: boolean;
  canOutput: boolean;
  accessible: boolean;
}

export type CameraBackend =
  | "v4l2Loopback"
  | "pipeWire"
  | "obsVirtualCam"
  | "windowsMediaFoundation"
  | "windowsDirectShow"
  | "macOsCmio"
  | "unsupported";

export interface SidecarTelemetry {
  available: boolean;
  running: boolean;
  executionProvider: string;
  modelsLoaded: {
    rvm: boolean;
    faceMesh: boolean;
  };
  fps: number;
  latencyMs: number;
  framesSent: number;
  eyeGuard: string;
  backgroundMode: string;
  lastError: string | null;
}

export interface CameraDiagnostics {
  supportedOs: boolean;
  moduleLoaded: boolean;
  virtualDeviceReady: boolean;
  recommendedDevice: string | null;
  setupCommand: string;
  error: string | null;
  virtualDevices: CameraDeviceInfo[];
  physicalDevices: CameraDeviceInfo[];
  backend: CameraBackend;
  canAutoSetup: boolean;
  secureBootEnabled: boolean;
  setupHint: string | null;
  pipewireAvailable: boolean;
  obsAvailable?: boolean;
  exclusiveCapsOk?: boolean;
  distroId?: string | null;
}

export interface CameraBackendStatus {
  running: boolean;
  testPattern: boolean;
  devicePath: string | null;
  pixelFormat: "yuv420" | "nv12" | "yuyv" | null;
  width: number;
  height: number;
  fps: number;
  framesWritten: number;
  framesDropped: number;
  lastWriteUs: number;
  lastError: string | null;
  engine?: CameraEngineMode;
  sidecar?: SidecarTelemetry;
  diagnostics: CameraDiagnostics;
}

export interface CameraBridge {
  invoke<T>(command: string, args?: unknown): Promise<T>;
}

export interface CameraUiBinding {
  refreshStatus(): Promise<void>;
  detach(): void;
}

export interface CameraController {
  attachUi(copyText: (input: HTMLInputElement) => Promise<boolean>): CameraUiBinding;
  refreshStatus(): Promise<void>;
  stop(): Promise<void>;
  dispose(): void;
}

export interface CameraPanelHandle {
  refreshStatus(): Promise<void>;
  stop(): Promise<void>;
  dispose(): void;
}

interface MountedUi {
  settingsDialog: HTMLDialogElement | null;
  engineSelect: HTMLSelectElement | null;
  providerStatusEl: HTMLElement | null;
  inputSelect: HTMLSelectElement;
  refreshBtn: HTMLButtonElement | null;
  vcamStatusEl: HTMLElement | null;
  telemetryEl: HTMLElement | null;
  previewCanvas: HTMLCanvasElement;
  toggleBtn: HTMLButtonElement;
  testPatternBtn: HTMLButtonElement | null;
  bgModeSelect: HTMLSelectElement | null;
  bgBlurRow: HTMLElement | null;
  bgBlurStrengthSlider: HTMLInputElement | null;
  bgBlurStrengthOut: HTMLOutputElement | null;
  bgPresetRow: HTMLElement | null;
  bgPresetSelect: HTMLSelectElement | null;
  bgImageRow: HTMLElement | null;
  bgFileInput: HTMLInputElement | null;
  bgImageNameEl: HTMLElement | null;
  bgClearBtn: HTMLButtonElement | null;
  skinSlider: HTMLInputElement | null;
  skinOut: HTMLOutputElement | null;
  lightSlider: HTMLInputElement | null;
  lightOut: HTMLOutputElement | null;
  framingSlider: HTMLInputElement | null;
  framingOut: HTMLOutputElement | null;
  bgBlurCheck: HTMLInputElement | null;
  eyeContactCheck: HTMLInputElement | null;
  eyeStatusEl: HTMLElement | null;
  diagnosticsEl: HTMLDetailsElement | null;
  diagnosticsTextEl: HTMLElement | null;
  setupAutoBtn: HTMLButtonElement | null;
  secureBootNoteEl: HTMLElement | null;
  setupHintEl: HTMLElement | null;
  setupCmdInput: HTMLInputElement | null;
  copySetupBtn: HTMLButtonElement | null;
  feedbackEl: HTMLElement | null;
  compareButtons: HTMLButtonElement[];
  previewProcessor: CameraGpuProcessor | null;
}

function readCameraPrefs(): {
  settings: CameraEnhancementSettings;
  stage1: CameraStage1Settings;
  inputDeviceId: string;
} {
  try {
    const raw = JSON.parse(localStorage.getItem(CAMERA_PREFS_KEY) ?? "null");
    const settings = normalizeCameraSettings(raw?.settings);
    const stage1 = normalizeCameraStage1Settings(raw?.stage1);
    if (!raw?.stage1 && settings.backgroundBlur) {
      stage1.backgroundMode = "blur";
    }
    settings.backgroundBlur = stage1.backgroundMode === "blur";
    return {
      settings,
      stage1,
      inputDeviceId: typeof raw?.inputDeviceId === "string" ? raw.inputDeviceId : "",
    };
  } catch {
    return {
      settings: { ...DEFAULT_CAMERA_SETTINGS },
      stage1: { ...DEFAULT_CAMERA_STAGE1_SETTINGS },
      inputDeviceId: "",
    };
  }
}

function saveCameraPrefs(
  settings: CameraEnhancementSettings,
  stage1: CameraStage1Settings,
  inputDeviceId: string,
): void {
  try {
    localStorage.setItem(CAMERA_PREFS_KEY, JSON.stringify({ settings, stage1, inputDeviceId }));
  } catch {
    // Ignore storage quota errors in restricted WebViews.
  }
}

function formatBackendLabel(backend: CameraBackend): string {
  switch (backend) {
    case "v4l2Loopback":
      return "v4l2loopback";
    case "pipeWire":
      return "PipeWire";
    case "obsVirtualCam":
      return "OBS VirtualCam";
    case "windowsMediaFoundation":
      return "Media Foundation";
    case "windowsDirectShow":
      return "DirectShow";
    case "macOsCmio":
      return "CMIOExtension";
    default:
      return "Не поддерживается";
  }
}

function formatPixelFormatLabel(fmt: CameraBackendStatus["pixelFormat"]): string {
  if (fmt === "yuv420") return "YU12";
  if (fmt === "nv12") return "NV12";
  if (fmt === "yuyv") return "YUYV";
  return "";
}

function formatProviderLabel(provider: string | undefined): string {
  switch ((provider ?? "cpu").toLowerCase()) {
    case "cuda":
      return "CUDA";
    case "directml":
    case "dml":
      return "DirectML";
    case "coreml":
      return "CoreML";
    case "cpu":
      return "CPU";
    default:
      return (provider ?? "CPU").toUpperCase();
  }
}

function describeSidecarEyeGuard(guard: string, enabled: boolean): string {
  if (!enabled) return "";
  switch (guard) {
    case "active":
      return "Активен · ONNX FaceMesh + коррекция радужки";
    case "blink":
      return "Пауза на моргании";
    case "head-turn":
      return "Ослаблен при повороте головы";
    case "occluded":
      return "Ослаблен при перекрытии лица";
    case "no-face":
      return "Поиск лица…";
    default:
      return "";
  }
}

function describeEyeStatus(stats: EyeContactStats): string {
  if (!stats.enabled) return "";
  if (stats.fallbackToStage2) {
    return `Автопереключение на Этап 2 (${stats.avgInferenceMs.toFixed(0)} мс > 33 мс)`;
  }
  switch (stats.guardReason) {
    case "active": {
      const engine = stats.backend === "onnx" ? "ONNX" : "локальный доворот";
      return `Активен · ${engine} (${stats.avgInferenceMs.toFixed(1)} мс)`;
    }
    case "blink":
      return "Пауза на моргании";
    case "head-turn":
      return "Ослаблен при повороте головы";
    case "occluded":
      return "Ослаблен при перекрытии лица";
    case "no-face":
      return "Поиск лица…";
    default:
      return "";
  }
}

export function createCameraController(bridge: CameraBridge): CameraController {
  const prefs = readCameraPrefs();
  let settings: CameraEnhancementSettings = prefs.settings;
  let stage1: CameraStage1Settings = prefs.stage1;
  let selectedInputId = prefs.inputDeviceId;
  let backendStatus: CameraBackendStatus | null = null;
  let lastFeedback = "";
  let customBgFileName = "";
  let customBgSource: ImageBitmap | HTMLImageElement | null = null;

  let active = false;
  let sidecarActive = false;
  let starting = false;
  let settingUp = false;
  let runGeneration = 0;
  let testPatternRunning = false;
  let stream: MediaStream | null = null;
  let videoEl: HTMLVideoElement | null = null;
  let outputCanvas: HTMLCanvasElement | null = null;
  let outputProcessor: CameraGpuProcessor | null = null;
  let previewEyeCanvas: HTMLCanvasElement | null = null;
  let previewEyeCtx: CanvasRenderingContext2D | null = null;
  let previewEyeImage: ImageData | null = null;
  let sidecarPreviewCanvas: HTMLCanvasElement | null = null;
  let sidecarPreviewCtx: CanvasRenderingContext2D | null = null;
  let sidecarPreviewImage: ImageData | null = null;
  let analysisCanvas: HTMLCanvasElement | null = null;
  let analysisCtx: CanvasRenderingContext2D | null = null;
  let packetBuffer: Uint8Array | null = null;
  let rafId = 0;
  let fallbackTimerId = 0;
  let sidecarPreviewTimerId = 0;
  let sidecarStatusTimerId = 0;
  let configureDebounceTimerId = 0;
  let fetchingSidecarPreview = false;
  let pushingFrame = false;
  let consecutivePushErrors = 0;
  let lastFrameAt = 0;
  let lastPushAt = 0;
  let smoothedPipelineMs = 0;
  let smoothedFps = 0;
  let landmarks: FaceLandmarks = DEFAULT_FACE_LANDMARKS;
  let wbGains: WhiteBalanceGains = DEFAULT_WB_GAINS;
  const autoFramer = new AutoFramer();
  const eyeContact = new EyeContactController();

  let ui: MountedUi | null = null;

  function buildSidecarPayload(): Record<string, unknown> {
    return {
      skin: settings.skin,
      light: settings.light,
      autoFraming: settings.autoFraming,
      eyeContact: settings.eyeContact,
      backgroundMode: stage1.backgroundMode,
      backgroundBlurStrength: stage1.backgroundBlurStrength,
      backgroundPreset: stage1.backgroundPreset,
      preferredProvider: stage1.preferredProvider,
    };
  }

  function scheduleSidecarConfigure(): void {
    if (!sidecarActive) return;
    if (configureDebounceTimerId) {
      window.clearTimeout(configureDebounceTimerId);
    }
    configureDebounceTimerId = window.setTimeout(() => {
      configureDebounceTimerId = 0;
      if (!sidecarActive) return;
      void bridge
        .invoke<SidecarTelemetry>("camera_configure", { settings: buildSidecarPayload() })
        .then((telem) => {
          if (backendStatus) {
            backendStatus = { ...backendStatus, sidecar: telem };
            renderProviderBadge();
          }
        })
        .catch(() => {});
    }, 35);
  }

  function resolveSidecarInputDevice(): string | null {
    if (selectedInputId.startsWith("/dev/video") || /^\d+$/.test(selectedInputId)) {
      return selectedInputId;
    }
    const physical = backendStatus?.diagnostics.physicalDevices ?? [];
    return physical[0]?.path ?? null;
  }

  function setFeedback(text: string): void {
    lastFeedback = text;
    if (ui?.feedbackEl) ui.feedbackEl.textContent = text;
  }

  function isPreviewVisible(): boolean {
    if (!ui) return false;
    if (ui.settingsDialog && !ui.settingsDialog.open) return false;
    return !document.hidden;
  }

  function ensurePreviewProcessor(): CameraGpuProcessor | null {
    if (!ui || !active) return null;
    if (!ui.previewProcessor) {
      ui.previewProcessor = new CameraGpuProcessor(ui.previewCanvas, PREVIEW_WIDTH, PREVIEW_HEIGHT);
      if (customBgSource) {
        ui.previewProcessor.setCustomBackgroundImage(customBgSource);
      }
    }
    return ui.previewProcessor;
  }

  function renderProviderBadge(): void {
    if (!ui?.providerStatusEl) return;
    const telem = backendStatus?.sidecar;
    if (sidecarActive && telem) {
      const prov = formatProviderLabel(telem.executionProvider);
      const modelTag = telem.modelsLoaded?.rvm ? "RVM ONNX" : "ONNX/CV";
      const fpsText = telem.fps > 0 ? `${Math.round(telem.fps)} fps` : "старт…";
      const latText = telem.latencyMs > 0 ? `${telem.latencyMs.toFixed(1)} мс` : "";
      ui.providerStatusEl.textContent = `ONNX Sidecar (${prov} · ${modelTag}) · ${fpsText}${latText ? ` · ${latText}` : ""}`;
      if (ui.telemetryEl) {
        ui.telemetryEl.hidden = false;
        ui.telemetryEl.textContent = `ONNX Sidecar (${prov}) · ${fpsText}${latText ? ` · обработка ${latText}` : ""} · кадров: ${backendStatus?.framesWritten ?? telem.framesSent}`;
      }
      if (ui.eyeStatusEl) {
        ui.eyeStatusEl.textContent = describeSidecarEyeGuard(telem.eyeGuard, settings.eyeContact);
      }
      return;
    }

    if (active && !sidecarActive) {
      ui.providerStatusEl.textContent = `WebGL2 fallback · ${Math.round(smoothedFps || TARGET_FPS)} fps`;
      return;
    }

    if (stage1.engine === "onnxSidecar") {
      const available = telem?.available !== false;
      const prov = formatProviderLabel(telem?.executionProvider);
      ui.providerStatusEl.textContent = available
        ? `Движок: ONNX Sidecar (${prov} · готов)`
        : "ONNX Sidecar недоступен — будет использован WebGL2 fallback";
    } else {
      ui.providerStatusEl.textContent = "Движок: WebGL2 (встроенный fallback)";
    }
  }

  function syncControls(): void {
    if (!ui) return;
    if (ui.engineSelect) ui.engineSelect.value = stage1.engine;
    if (ui.bgModeSelect) ui.bgModeSelect.value = stage1.backgroundMode;
    if (ui.bgBlurRow) ui.bgBlurRow.hidden = stage1.backgroundMode !== "blur";
    if (ui.bgBlurStrengthSlider) ui.bgBlurStrengthSlider.value = String(stage1.backgroundBlurStrength);
    if (ui.bgBlurStrengthOut) ui.bgBlurStrengthOut.value = `${stage1.backgroundBlurStrength}%`;
    if (ui.bgPresetRow) ui.bgPresetRow.hidden = stage1.backgroundMode !== "preset";
    if (ui.bgPresetSelect) ui.bgPresetSelect.value = stage1.backgroundPreset;
    if (ui.bgImageRow) ui.bgImageRow.hidden = stage1.backgroundMode !== "image";
    if (ui.bgImageNameEl) {
      ui.bgImageNameEl.textContent = customBgFileName || "Файл не выбран";
    }
    if (ui.bgClearBtn) ui.bgClearBtn.hidden = customBgFileName.length === 0;
    if (ui.skinSlider) ui.skinSlider.value = String(settings.skin);
    if (ui.skinOut) ui.skinOut.value = `${settings.skin}%`;
    if (ui.lightSlider) ui.lightSlider.value = String(settings.light);
    if (ui.lightOut) ui.lightOut.value = `${settings.light}%`;
    if (ui.framingSlider) ui.framingSlider.value = String(settings.autoFraming);
    if (ui.framingOut) ui.framingOut.value = `${settings.autoFraming}%`;
    if (ui.bgBlurCheck) ui.bgBlurCheck.checked = stage1.backgroundMode === "blur";
    if (ui.eyeContactCheck) ui.eyeContactCheck.checked = settings.eyeContact;
    for (const btn of ui.compareButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.cameraCompare === settings.compareMode));
    }
    ui.toggleBtn.setAttribute("aria-pressed", String(active || starting));
    ui.toggleBtn.disabled = settingUp;
    ui.toggleBtn.textContent = starting
      ? "Подключаем камеру… (нажмите для отмены)"
      : active
        ? "Выключить виртуальную камеру"
        : "Включить виртуальную камеру";
    if (ui.testPatternBtn) {
      ui.testPatternBtn.setAttribute("aria-pressed", String(testPatternRunning));
      ui.testPatternBtn.textContent = testPatternRunning ? "Остановить тест-сигнал" : "Тест-сигнал (30 fps)";
      ui.testPatternBtn.disabled = active || starting || settingUp;
    }
    if (ui.setupAutoBtn) {
      ui.setupAutoBtn.disabled = settingUp;
      ui.setupAutoBtn.textContent = settingUp
        ? "Настраиваем камеру…"
        : "Настроить камеру (1 клик)";
    }
    if (ui.feedbackEl) ui.feedbackEl.textContent = lastFeedback;
    if (!active && ui.telemetryEl) ui.telemetryEl.hidden = true;
    renderProviderBadge();
  }

  function renderBackendStatus(): void {
    if (!ui?.vcamStatusEl) return;
    if (!backendStatus) {
      ui.vcamStatusEl.textContent = "Проверяем виртуальную камеру…";
      return;
    }

    const diag = backendStatus.diagnostics;
    const showAutoSetup = !diag.virtualDeviceReady && Boolean(diag.canAutoSetup);
    if (ui.setupAutoBtn) {
      ui.setupAutoBtn.hidden = !showAutoSetup;
      ui.setupAutoBtn.disabled = settingUp;
    }
    if (ui.secureBootNoteEl) {
      const showSecureBoot = Boolean(diag.secureBootEnabled) && !diag.virtualDeviceReady;
      ui.secureBootNoteEl.hidden = !showSecureBoot;
      ui.secureBootNoteEl.textContent = showSecureBoot
        ? "Включён Secure Boot: при ошибке загрузки модуля v4l2loopback потребуется подписать модуль через MOK (mokutil) или отключить Secure Boot в BIOS."
        : "";
    }
    if (ui.setupHintEl) {
      const hint = diag.setupHint?.trim() ?? "";
      ui.setupHintEl.textContent = hint;
      ui.setupHintEl.hidden = hint.length === 0;
    }

    if (!diag.supportedOs) {
      ui.vcamStatusEl.textContent = diag.error ?? "Виртуальная камера не поддерживается на данной ОС.";
      if (ui.diagnosticsEl) ui.diagnosticsEl.hidden = true;
      return;
    }

    if (diag.virtualDeviceReady) {
      const dev = backendStatus.devicePath ?? diag.recommendedDevice ?? "/dev/video10";
      const deviceName = diag.virtualDevices?.[0]?.name?.trim() || "HD USB Camera";
      const backendTag = formatBackendLabel(diag.backend);
      const pixTag = formatPixelFormatLabel(backendStatus.pixelFormat);
      if (backendStatus.running) {
        const modeLabel = backendStatus.testPattern
          ? "тест-сигнал"
          : sidecarActive
            ? "ONNX Sidecar"
            : "WebGL2";
        ui.vcamStatusEl.textContent = `Активна [${backendTag}${pixTag ? ` · ${pixTag}` : ""}]: ${deviceName} (${dev}) · ${backendStatus.width}×${backendStatus.height} @ ${backendStatus.fps} fps (${modeLabel})`;
      } else {
        const obsSuffix = diag.obsAvailable && diag.backend !== "obsVirtualCam" ? " · OBS резерв доступен" : "";
        ui.vcamStatusEl.textContent = `Готова [${backendTag}]: ${deviceName} (${dev})${obsSuffix}`;
      }
      if (ui.diagnosticsEl) ui.diagnosticsEl.hidden = true;
    } else {
      const backendTag = formatBackendLabel(diag.backend);
      ui.vcamStatusEl.textContent = `[${backendTag}] ${diag.error ?? "Виртуальная камера не настроена."}`;
      if (ui.diagnosticsEl) {
        ui.diagnosticsEl.hidden = false;
        ui.diagnosticsEl.open = !showAutoSetup;
      }
      if (ui.diagnosticsTextEl) {
        ui.diagnosticsTextEl.textContent =
          diag.error ?? "Выполните настройку драйвера виртуальной камеры:";
      }
      if (ui.setupCmdInput) {
        ui.setupCmdInput.value = diag.setupCommand;
      }
    }
    renderProviderBadge();
  }

  async function refreshInputDevices(): Promise<void> {
    if (!ui?.inputSelect) return;
    const prevValue = selectedInputId || ui.inputSelect.value;
    const options: { id: string; label: string }[] = [];

    if (stage1.engine === "onnxSidecar" && backendStatus?.diagnostics.physicalDevices?.length) {
      for (const dev of backendStatus.diagnostics.physicalDevices) {
        options.push({
          id: dev.path,
          label: `${dev.name} (${dev.path})`,
        });
      }
    } else if (navigator.mediaDevices?.enumerateDevices) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        let idx = 1;
        for (const dev of devices) {
          if (dev.kind !== "videoinput") continue;
          if (!dev.deviceId) continue;
          // Hide our own virtual camera from the input list to prevent feedback loops.
          if (
            dev.label &&
            (dev.label.toLowerCase().includes("hd usb camera") ||
              dev.label.toLowerCase().includes("replika camera") ||
              dev.label.toLowerCase().includes("obs virtual camera"))
          ) {
            continue;
          }
          options.push({
            id: dev.deviceId,
            label: dev.label || `Веб-камера ${idx++}`,
          });
        }
      } catch {
        // Ignore enumerateDevices errors when camera permission isn't granted yet.
      }
    }

    if (options.length === 0 && backendStatus?.diagnostics.physicalDevices?.length) {
      for (const dev of backendStatus.diagnostics.physicalDevices) {
        options.push({
          id: dev.path,
          label: `${dev.name} (${dev.path})`,
        });
      }
    }

    if (!ui?.inputSelect) return;
    ui.inputSelect.replaceChildren();
    if (options.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Системная веб-камера (список уточнится после включения)";
      ui.inputSelect.append(opt);
    } else {
      for (const item of options) {
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = item.label;
        ui.inputSelect.append(opt);
      }
      if (options.some((o) => o.id === prevValue)) {
        ui.inputSelect.value = prevValue;
      }
    }
    selectedInputId = ui.inputSelect.value;
  }

  async function refreshStatus(): Promise<void> {
    try {
      backendStatus = await bridge.invoke<CameraBackendStatus>("camera_status");
      testPatternRunning = backendStatus.running && backendStatus.testPattern;
      renderBackendStatus();
    } catch {
      if (ui?.vcamStatusEl) {
        ui.vcamStatusEl.textContent = "Не удалось получить статус виртуальной камеры.";
      }
    }
    await refreshInputDevices();
    syncControls();
  }

  function clearSchedulers(): void {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (fallbackTimerId) {
      window.clearInterval(fallbackTimerId);
      fallbackTimerId = 0;
    }
    if (sidecarPreviewTimerId) {
      window.clearInterval(sidecarPreviewTimerId);
      sidecarPreviewTimerId = 0;
    }
    if (sidecarStatusTimerId) {
      window.clearInterval(sidecarStatusTimerId);
      sidecarStatusTimerId = 0;
    }
    if (configureDebounceTimerId) {
      window.clearTimeout(configureDebounceTimerId);
      configureDebounceTimerId = 0;
    }
  }

  function releaseMediaResources(): void {
    clearSchedulers();
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      stream = null;
    }
    if (videoEl) {
      videoEl.pause();
      videoEl.srcObject = null;
      videoEl = null;
    }
    outputProcessor?.dispose(true);
    outputProcessor = null;
    // Keep the WebGL2 context alive on the persistent DOM previewCanvas so
    // subsequent start/stop or device-switch cycles render cleanly.
    if (ui?.previewProcessor) {
      ui.previewProcessor.dispose(false);
      ui.previewProcessor = null;
    }
    previewEyeCanvas = null;
    previewEyeCtx = null;
    previewEyeImage = null;
    sidecarPreviewCanvas = null;
    sidecarPreviewCtx = null;
    sidecarPreviewImage = null;
    outputCanvas = null;
    analysisCanvas = null;
    analysisCtx = null;
    packetBuffer = null;
    eyeContact.dispose();
    autoFramer.reset();
    landmarks = DEFAULT_FACE_LANDMARKS;
    wbGains = DEFAULT_WB_GAINS;
    fetchingSidecarPreview = false;
    pushingFrame = false;
    consecutivePushErrors = 0;
    active = false;
    sidecarActive = false;
    starting = false;
    if (ui?.telemetryEl) ui.telemetryEl.hidden = true;
    if (ui?.eyeStatusEl) ui.eyeStatusEl.textContent = "";
  }

  async function stopPipeline(): Promise<void> {
    runGeneration++;
    releaseMediaResources();
    testPatternRunning = false;
    try {
      backendStatus = await bridge.invoke<CameraBackendStatus>("camera_stop");
    } catch {
      // Best-effort backend stop.
    }
    renderBackendStatus();
    syncControls();
  }

  function processTick(now: number): void {
    if (!active || !videoEl || !outputProcessor || !analysisCtx) return;
    if (videoEl.readyState < 2) return;

    const minIntervalMs = 1000 / TARGET_FPS;
    if (lastFrameAt > 0 && now - lastFrameAt < minIntervalMs * 0.85) return;

    const dtSec = lastFrameAt > 0 ? (now - lastFrameAt) / 1000 : 1 / TARGET_FPS;
    lastFrameAt = now;
    if (dtSec > 0.001) {
      const instFps = 1 / dtSec;
      smoothedFps = smoothedFps === 0 ? instFps : smoothedFps * 0.85 + instFps * 0.15;
    }

    const t0 = performance.now();

    // 1. Lightweight downscaled analysis for face landmarks + damped AWB
    analysisCtx.drawImage(videoEl, 0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
    const analysisData = analysisCtx.getImageData(0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT).data;
    landmarks = estimateFaceLandmarks(analysisData, ANALYSIS_WIDTH, ANALYSIS_HEIGHT, landmarks);
    wbGains = estimateWhiteBalanceGains(analysisData, ANALYSIS_WIDTH, ANALYSIS_HEIGHT, wbGains);
    const transform = autoFramer.update(landmarks, settings.autoFraming, dtSec);

    // 2. Full 1280x720 output canvas (always full enhanced frame for virtual camera)
    outputProcessor.render(videoEl, {
      settings,
      stage1,
      landmarks,
      transform,
      wbGains,
      applyCompareMode: false,
    });

    const showPreview = isPreviewVisible();
    const previewProc = showPreview ? ensurePreviewProcessor() : null;

    // 3. Readback + optional Stage 3 Eye Contact (with landmarks mapped to auto-framed coords) + push to Rust V4L2 sink
    let eyePreviewUpdated = false;
    if (!pushingFrame && now - lastPushAt >= minIntervalMs * 0.85) {
      const rgba = outputProcessor.readRgbaTopDown();
      const framedLandmarks = transformLandmarksForAutoFrame(landmarks, transform);
      const eyeStats = eyeContact.processFrame(
        rgba,
        OUTPUT_WIDTH,
        OUTPUT_HEIGHT,
        framedLandmarks,
        settings.eyeContact,
      );
      if (ui?.eyeStatusEl) {
        ui.eyeStatusEl.textContent = describeEyeStatus(eyeStats);
      }

      // Render Eye Contact result to preview only when settings dialog is open and visible.
      if (
        showPreview &&
        previewProc &&
        eyeStats.active &&
        settings.compareMode === "after" &&
        previewEyeCtx &&
        previewEyeCanvas &&
        previewEyeImage
      ) {
        previewEyeImage.data.set(rgba);
        previewEyeCtx.putImageData(previewEyeImage, 0, 0);
        previewProc.render(previewEyeCanvas, {
          settings: { ...settings, skin: 0, light: 0, autoFraming: 0, backgroundBlur: false, compareMode: "after" },
          landmarks: framedLandmarks,
          transform: { offsetX: 0, offsetY: 0, zoom: 1 },
          wbGains: DEFAULT_WB_GAINS,
          applyCompareMode: false,
        });
        eyePreviewUpdated = true;
      }

      const pipelineMs = performance.now() - t0;
      smoothedPipelineMs = smoothedPipelineMs === 0 ? pipelineMs : smoothedPipelineMs * 0.85 + pipelineMs * 0.15;
      if (ui?.telemetryEl) {
        ui.telemetryEl.hidden = false;
        const stageLabel = eyeStats.active ? "Этап 3 (Eye Contact)" : "Этап 2 (GPU-шейдер)";
        ui.telemetryEl.textContent = `${stageLabel} · ${Math.round(smoothedFps)} fps · обработка ${smoothedPipelineMs.toFixed(1)} мс`;
      }

      packetBuffer = packRgbaFramePacket(rgba, OUTPUT_WIDTH, OUTPUT_HEIGHT, packetBuffer ?? undefined);
      pushingFrame = true;
      lastPushAt = now;
      void bridge
        .invoke("camera_push_frame", packetBuffer)
        .then(() => {
          if (consecutivePushErrors >= MAX_CONSECUTIVE_PUSH_ERRORS) {
            setFeedback("");
          }
          consecutivePushErrors = 0;
        })
        .catch(() => {
          consecutivePushErrors += 1;
          if (consecutivePushErrors === MAX_CONSECUTIVE_PUSH_ERRORS) {
            setFeedback("Кадры не доходят до виртуальной камеры. Проверьте v4l2loopback и перезапустите камеру.");
          }
        })
        .finally(() => {
          pushingFrame = false;
        });
    }

    // 4. Preview canvas (only when settings dialog is open and visible)
    if (showPreview && previewProc && !eyePreviewUpdated) {
      previewProc.render(videoEl, {
        settings,
        stage1,
        landmarks,
        transform,
        wbGains,
        applyCompareMode: true,
      });
    }
  }

  function startSidecarLoops(): void {
    clearSchedulers();
    sidecarPreviewCanvas = document.createElement("canvas");
    sidecarPreviewCanvas.width = PREVIEW_WIDTH;
    sidecarPreviewCanvas.height = PREVIEW_HEIGHT;
    sidecarPreviewCtx = sidecarPreviewCanvas.getContext("2d");
    sidecarPreviewImage = sidecarPreviewCtx
      ? sidecarPreviewCtx.createImageData(PREVIEW_WIDTH, PREVIEW_HEIGHT)
      : null;

    sidecarPreviewTimerId = window.setInterval(() => {
      if (!sidecarActive || !isPreviewVisible() || fetchingSidecarPreview) return;
      fetchingSidecarPreview = true;
      void bridge
        .invoke<ArrayBuffer | Uint8Array | number[]>("camera_sidecar_preview")
        .then((raw) => {
          if (!sidecarActive || !sidecarPreviewCtx || !sidecarPreviewCanvas || !sidecarPreviewImage) return;
          const bytes =
            raw instanceof Uint8Array
              ? raw
              : raw instanceof ArrayBuffer
                ? new Uint8Array(raw)
                : Array.isArray(raw)
                  ? new Uint8Array(raw)
                  : null;
          if (!bytes || bytes.byteLength !== PREVIEW_WIDTH * PREVIEW_HEIGHT * 4) return;
          sidecarPreviewImage.data.set(bytes);
          sidecarPreviewCtx.putImageData(sidecarPreviewImage, 0, 0);
          const previewProc = ensurePreviewProcessor();
          if (previewProc) {
            previewProc.render(sidecarPreviewCanvas, {
              settings: { ...DEFAULT_CAMERA_SETTINGS, skin: 0, light: 0, autoFraming: 0, backgroundBlur: false, compareMode: "after" },
              landmarks: DEFAULT_FACE_LANDMARKS,
              transform: { offsetX: 0, offsetY: 0, zoom: 1 },
              wbGains: DEFAULT_WB_GAINS,
              applyCompareMode: false,
            });
          }
        })
        .catch(() => {})
        .finally(() => {
          fetchingSidecarPreview = false;
        });
    }, 125);

    sidecarStatusTimerId = window.setInterval(() => {
      if (!sidecarActive) return;
      void bridge
        .invoke<CameraBackendStatus>("camera_status")
        .then((status) => {
          if (!sidecarActive) return;
          backendStatus = status;
          renderBackendStatus();
          if (!status.running) {
            void stopPipeline();
            return;
          }
          if (status.sidecar && !status.sidecar.running) {
            const errMsg =
              status.sidecar.lastError ??
              "ONNX-воркер камеры остановился. Проверьте доступ к веб-камере.";
            const failedBeforeFirstFrame = status.sidecar.framesSent === 0;
            void stopPipeline().then(() => {
              if (failedBeforeFirstFrame && typeof navigator.mediaDevices?.getUserMedia === "function") {
                setFeedback(`${errMsg} Переключаемся на встроенный WebGL2 fallback…`);
                void startPipeline({ forceWebglFallback: true });
              } else {
                setFeedback(errMsg);
              }
            });
          }
        })
        .catch(() => {});
    }, 1000);
  }

  function renderLoop(now: number): void {
    if (!active) return;
    rafId = requestAnimationFrame(renderLoop);
    processTick(now);
  }

  function startSchedulers(): void {
    clearSchedulers();
    rafId = requestAnimationFrame(renderLoop);
    // Keep pushing frames at ~30 fps even when the Replika window is occluded or minimized
    // and WebKitGTK throttles or pauses requestAnimationFrame.
    fallbackTimerId = window.setInterval(() => {
      if (!active) return;
      const now = performance.now();
      if (lastFrameAt === 0 || now - lastFrameAt >= 50) {
        processTick(now);
      }
    }, Math.round(1000 / TARGET_FPS));
  }

  async function startPipeline(options?: { forceWebglFallback?: boolean }): Promise<void> {
    const gen = ++runGeneration;
    starting = true;
    if (!options?.forceWebglFallback) {
      setFeedback("");
    }
    syncControls();

    await refreshStatus();
    if (gen !== runGeneration) return;

    if (!backendStatus?.diagnostics.virtualDeviceReady) {
      starting = false;
      syncControls();
      setFeedback(backendStatus?.diagnostics.error ?? "Сначала настройте модуль v4l2loopback.");
      return;
    }

    // Primary Stage 1 path: Native ONNX Runtime sidecar (RVM + FaceMesh + Eye Contact)
    // Opens the physical camera directly in Python so WebView never contends on V4L2.
    if (
      !options?.forceWebglFallback &&
      stage1.engine === "onnxSidecar" &&
      backendStatus.sidecar?.available !== false
    ) {
      try {
        backendStatus = await bridge.invoke<CameraBackendStatus>("camera_start", {
          config: {
            devicePath: backendStatus.diagnostics.recommendedDevice,
            width: OUTPUT_WIDTH,
            height: OUTPUT_HEIGHT,
            fps: TARGET_FPS,
            testPattern: false,
            useSidecar: true,
            inputDevice: resolveSidecarInputDevice(),
            sidecarSettings: buildSidecarPayload(),
          },
        });
        if (gen !== runGeneration) {
          await stopPipeline();
          return;
        }
        starting = false;
        active = true;
        sidecarActive = true;
        testPatternRunning = false;
        renderBackendStatus();
        syncControls();
        startSidecarLoops();
        return;
      } catch (sidecarErr) {
        if (gen !== runGeneration) return;
        const code =
          sidecarErr && typeof sidecarErr === "object" && "code" in sidecarErr
            ? String((sidecarErr as { code?: unknown }).code ?? "")
            : "";
        if (!code.startsWith("camera-worker-")) {
          await stopPipeline();
          const msg =
            sidecarErr && typeof sidecarErr === "object" && "message" in sidecarErr && typeof sidecarErr.message === "string"
              ? sidecarErr.message
              : "Не удалось запустить ONNX-модуль камеры.";
          setFeedback(msg);
          return;
        }
        setFeedback("ONNX Sidecar недоступен — используем встроенный WebGL2 fallback.");
      }
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      starting = false;
      syncControls();
      setFeedback("Захват веб-камеры недоступен в текущем WebView.");
      return;
    }

    let acquiredStream: MediaStream | null = null;
    try {
      const videoConstraint: MediaTrackConstraints = {
        width: { ideal: OUTPUT_WIDTH },
        height: { ideal: OUTPUT_HEIGHT },
        frameRate: { ideal: TARGET_FPS, max: TARGET_FPS },
      };
      if (selectedInputId) {
        videoConstraint.deviceId = { exact: selectedInputId };
      }

      acquiredStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
      if (gen !== runGeneration) {
        for (const track of acquiredStream.getTracks()) track.stop();
        return;
      }
      stream = acquiredStream;
      await refreshInputDevices();
      if (gen !== runGeneration) {
        await stopPipeline();
        return;
      }

      backendStatus = await bridge.invoke<CameraBackendStatus>("camera_start", {
        config: {
          devicePath: backendStatus.diagnostics.recommendedDevice,
          width: OUTPUT_WIDTH,
          height: OUTPUT_HEIGHT,
          fps: TARGET_FPS,
          testPattern: false,
        },
      });
      if (gen !== runGeneration) {
        await stopPipeline();
        return;
      }

      videoEl = document.createElement("video");
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.srcObject = stream;
      await videoEl.play();
      if (gen !== runGeneration) {
        await stopPipeline();
        return;
      }

      outputCanvas = document.createElement("canvas");
      outputProcessor = new CameraGpuProcessor(outputCanvas, OUTPUT_WIDTH, OUTPUT_HEIGHT);
      if (customBgSource) {
        outputProcessor.setCustomBackgroundImage(customBgSource);
      }

      previewEyeCanvas = document.createElement("canvas");
      previewEyeCanvas.width = OUTPUT_WIDTH;
      previewEyeCanvas.height = OUTPUT_HEIGHT;
      previewEyeCtx = previewEyeCanvas.getContext("2d");
      previewEyeImage = previewEyeCtx ? previewEyeCtx.createImageData(OUTPUT_WIDTH, OUTPUT_HEIGHT) : null;

      analysisCanvas = document.createElement("canvas");
      analysisCanvas.width = ANALYSIS_WIDTH;
      analysisCanvas.height = ANALYSIS_HEIGHT;
      analysisCtx = analysisCanvas.getContext("2d", { willReadFrequently: true });

      eyeContact.resetBudget();
      if (settings.eyeContact) {
        eyeContact.start();
      }

      starting = false;
      active = true;
      testPatternRunning = false;
      consecutivePushErrors = 0;
      lastFrameAt = 0;
      lastPushAt = 0;
      smoothedFps = 0;
      smoothedPipelineMs = 0;
      renderBackendStatus();
      syncControls();
      startSchedulers();
    } catch (error) {
      if (acquiredStream && acquiredStream !== stream) {
        for (const track of acquiredStream.getTracks()) track.stop();
      }
      if (gen === runGeneration) {
        await stopPipeline();
        const message =
          error && typeof error === "object" && "message" in error && typeof error.message === "string"
            ? error.message
            : "Не удалось запустить виртуальную камеру. Проверьте доступ к веб-камере и v4l2loopback.";
        setFeedback(message);
      }
    }
  }

  async function toggleTestPattern(): Promise<void> {
    if (starting) return;
    setFeedback("");
    if (testPatternRunning) {
      await stopPipeline();
      return;
    }
    const gen = ++runGeneration;
    starting = true;
    syncControls();
    try {
      const status = await bridge.invoke<CameraBackendStatus>("camera_start", {
        config: {
          devicePath: backendStatus?.diagnostics.recommendedDevice ?? null,
          width: OUTPUT_WIDTH,
          height: OUTPUT_HEIGHT,
          fps: TARGET_FPS,
          testPattern: true,
        },
      });
      if (gen !== runGeneration) {
        await stopPipeline();
        return;
      }
      backendStatus = status;
      starting = false;
      testPatternRunning = true;
      renderBackendStatus();
      syncControls();
    } catch (error) {
      if (gen !== runGeneration) return;
      starting = false;
      syncControls();
      const message =
        error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : "Не удалось запустить тестовый сигнал виртуальной камеры.";
      setFeedback(message);
    }
  }

  async function runAutoSetup(): Promise<void> {
    if (settingUp) return;
    settingUp = true;
    setFeedback("Запрашиваем права и настраиваем виртуальную камеру…");
    syncControls();
    try {
      backendStatus = await bridge.invoke<CameraBackendStatus>("camera_setup");
      testPatternRunning = backendStatus.running && backendStatus.testPattern;
      settingUp = false;
      renderBackendStatus();
      await refreshInputDevices();
      syncControls();
      if (backendStatus.diagnostics.virtualDeviceReady) {
        setFeedback("Виртуальная камера настроена и готова к работе.");
      } else {
        setFeedback(
          backendStatus.diagnostics.error ??
            "Настройка завершена, но виртуальная камера ещё не готова. Проверьте диагностику ниже.",
        );
      }
    } catch (error) {
      settingUp = false;
      const message =
        error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : "Не удалось настроить виртуальную камеру автоматически.";
      setFeedback(message);
      await refreshStatus();
    }
  }

  function detachCurrentUi(): void {
    if (!ui) return;
    if (ui.previewProcessor) {
      ui.previewProcessor.dispose(false);
      ui.previewProcessor = null;
    }
    ui = null;
  }

  function attachUi(copyText: (input: HTMLInputElement) => Promise<boolean>): CameraUiBinding {
    detachCurrentUi();
    const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
    const inputSelect = byId<HTMLSelectElement>("camera-input-device");
    const toggleBtn = byId<HTMLButtonElement>("camera-toggle");
    const previewCanvas = byId<HTMLCanvasElement>("camera-preview");

    if (!inputSelect || !toggleBtn || !previewCanvas) {
      return {
        refreshStatus: async () => {},
        detach: () => {},
      };
    }

    const mounted: MountedUi = {
      settingsDialog: byId<HTMLDialogElement>("focus-settings"),
      engineSelect: byId<HTMLSelectElement>("camera-engine"),
      providerStatusEl: byId<HTMLElement>("camera-provider-status"),
      inputSelect,
      refreshBtn: byId<HTMLButtonElement>("camera-refresh-status"),
      vcamStatusEl: byId<HTMLElement>("camera-vcam-status"),
      telemetryEl: byId<HTMLElement>("camera-telemetry"),
      previewCanvas,
      toggleBtn,
      testPatternBtn: byId<HTMLButtonElement>("camera-test-pattern"),
      bgModeSelect: byId<HTMLSelectElement>("camera-bg-mode"),
      bgBlurRow: byId<HTMLElement>("camera-bg-blur-row"),
      bgBlurStrengthSlider: byId<HTMLInputElement>("camera-bg-blur-strength"),
      bgBlurStrengthOut: byId<HTMLOutputElement>("camera-bg-blur-value"),
      bgPresetRow: byId<HTMLElement>("camera-bg-preset-row"),
      bgPresetSelect: byId<HTMLSelectElement>("camera-bg-preset"),
      bgImageRow: byId<HTMLElement>("camera-bg-image-row"),
      bgFileInput: byId<HTMLInputElement>("camera-bg-file"),
      bgImageNameEl: byId<HTMLElement>("camera-bg-image-name"),
      bgClearBtn: byId<HTMLButtonElement>("camera-bg-clear"),
      skinSlider: byId<HTMLInputElement>("camera-skin"),
      skinOut: byId<HTMLOutputElement>("camera-skin-value"),
      lightSlider: byId<HTMLInputElement>("camera-light"),
      lightOut: byId<HTMLOutputElement>("camera-light-value"),
      framingSlider: byId<HTMLInputElement>("camera-framing"),
      framingOut: byId<HTMLOutputElement>("camera-framing-value"),
      bgBlurCheck: byId<HTMLInputElement>("camera-bg-blur"),
      eyeContactCheck: byId<HTMLInputElement>("camera-eye-contact"),
      eyeStatusEl: byId<HTMLElement>("camera-eye-status"),
      diagnosticsEl: byId<HTMLDetailsElement>("camera-diagnostics"),
      diagnosticsTextEl: byId<HTMLElement>("camera-diagnostics-text"),
      setupAutoBtn: byId<HTMLButtonElement>("camera-setup-auto"),
      secureBootNoteEl: byId<HTMLElement>("camera-secure-boot-note"),
      setupHintEl: byId<HTMLElement>("camera-setup-hint"),
      setupCmdInput: byId<HTMLInputElement>("camera-setup-command"),
      copySetupBtn: byId<HTMLButtonElement>("camera-copy-setup"),
      feedbackEl: byId<HTMLElement>("camera-feedback"),
      compareButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("[data-camera-compare]")),
      previewProcessor: null,
    };
    ui = mounted;

    mounted.toggleBtn.onclick = () => {
      if (active || starting) {
        void stopPipeline();
      } else {
        void startPipeline();
      }
    };

    if (mounted.testPatternBtn) {
      mounted.testPatternBtn.onclick = () => void toggleTestPattern();
    }

    if (mounted.refreshBtn) {
      mounted.refreshBtn.onclick = () => void refreshStatus();
    }

    if (mounted.setupAutoBtn) {
      mounted.setupAutoBtn.onclick = () => void runAutoSetup();
    }

    if (mounted.engineSelect) {
      mounted.engineSelect.onchange = () => {
        const nextEngine = mounted.engineSelect!.value as CameraEngineMode;
        stage1 = normalizeCameraStage1Settings({ ...stage1, engine: nextEngine });
        saveCameraPrefs(settings, stage1, selectedInputId);
        void refreshInputDevices();
        syncControls();
        if (active) {
          void stopPipeline().then(() => startPipeline());
        }
      };
    }

    mounted.inputSelect.onchange = () => {
      selectedInputId = mounted.inputSelect.value;
      saveCameraPrefs(settings, stage1, selectedInputId);
      if (active) {
        void stopPipeline().then(() => startPipeline());
      }
    };

    const setBackgroundMode = (mode: CameraBackgroundMode) => {
      stage1 = normalizeCameraStage1Settings({ ...stage1, backgroundMode: mode });
      settings = normalizeCameraSettings({ ...settings, backgroundBlur: mode === "blur" });
      saveCameraPrefs(settings, stage1, selectedInputId);
      syncControls();
      scheduleSidecarConfigure();
    };

    if (mounted.bgModeSelect) {
      mounted.bgModeSelect.onchange = () => {
        setBackgroundMode(mounted.bgModeSelect!.value as CameraBackgroundMode);
      };
    }

    if (mounted.bgBlurStrengthSlider) {
      mounted.bgBlurStrengthSlider.oninput = () => {
        stage1 = normalizeCameraStage1Settings({
          ...stage1,
          backgroundBlurStrength: mounted.bgBlurStrengthSlider!.valueAsNumber,
        });
        saveCameraPrefs(settings, stage1, selectedInputId);
        syncControls();
        scheduleSidecarConfigure();
      };
    }

    if (mounted.bgPresetSelect) {
      mounted.bgPresetSelect.onchange = () => {
        stage1 = normalizeCameraStage1Settings({
          ...stage1,
          backgroundPreset: mounted.bgPresetSelect!.value as CameraStudioPreset,
        });
        saveCameraPrefs(settings, stage1, selectedInputId);
        syncControls();
        scheduleSidecarConfigure();
      };
    }

    if (mounted.bgFileInput) {
      mounted.bgFileInput.onchange = () => {
        const file = mounted.bgFileInput?.files?.[0];
        if (!file) return;
        if (file.size > MAX_BG_IMAGE_BYTES) {
          setFeedback("Фоновое изображение должно быть не больше 10 МБ.");
          return;
        }
        const hasAllowedMime = ["image/png", "image/jpeg", "image/webp"].includes(file.type);
        const hasAllowedExt = /\.(png|jpe?g|webp)$/i.test(file.name);
        if (!hasAllowedMime && !(file.type === "" && hasAllowedExt)) {
          setFeedback("Поддерживаются только изображения PNG, JPEG или WebP.");
          return;
        }
        void (async () => {
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            await bridge.invoke("camera_set_background_image", bytes);
            if (typeof createImageBitmap === "function") {
              const bmp = await createImageBitmap(file);
              if (customBgSource && "close" in customBgSource) {
                customBgSource.close();
              }
              customBgSource = bmp;
              outputProcessor?.setCustomBackgroundImage(bmp);
              ui?.previewProcessor?.setCustomBackgroundImage(bmp);
            }
            customBgFileName = file.name;
            setFeedback("");
            setBackgroundMode("image");
          } catch {
            setFeedback("Не удалось загрузить изображение фона.");
          }
        })();
      };
    }

    if (mounted.bgClearBtn) {
      mounted.bgClearBtn.onclick = () => {
        customBgFileName = "";
        if (customBgSource && "close" in customBgSource) {
          customBgSource.close();
        }
        customBgSource = null;
        outputProcessor?.setCustomBackgroundImage(null);
        ui?.previewProcessor?.setCustomBackgroundImage(null);
        if (mounted.bgFileInput) mounted.bgFileInput.value = "";
        void bridge.invoke("camera_set_background_image", new Uint8Array(0)).catch(() => {});
        if (stage1.backgroundMode === "image") {
          setBackgroundMode("none");
        } else {
          syncControls();
        }
      };
    }

    const bindSlider = (input: HTMLInputElement | null, key: "skin" | "light" | "autoFraming") => {
      if (!input) return;
      input.oninput = () => {
        settings = normalizeCameraSettings({ ...settings, [key]: input.valueAsNumber });
        saveCameraPrefs(settings, stage1, selectedInputId);
        syncControls();
        scheduleSidecarConfigure();
      };
    };
    bindSlider(mounted.skinSlider, "skin");
    bindSlider(mounted.lightSlider, "light");
    bindSlider(mounted.framingSlider, "autoFraming");

    if (mounted.bgBlurCheck) {
      mounted.bgBlurCheck.onchange = () => {
        setBackgroundMode(mounted.bgBlurCheck!.checked ? "blur" : "none");
      };
    }

    if (mounted.eyeContactCheck) {
      mounted.eyeContactCheck.onchange = () => {
        settings = normalizeCameraSettings({ ...settings, eyeContact: mounted.eyeContactCheck!.checked });
        saveCameraPrefs(settings, stage1, selectedInputId);
        if (settings.eyeContact) {
          eyeContact.resetBudget();
          if (active && !sidecarActive) eyeContact.start();
        } else {
          eyeContact.dispose();
          if (mounted.eyeStatusEl) mounted.eyeStatusEl.textContent = "";
        }
        syncControls();
        scheduleSidecarConfigure();
      };
    }

    for (const btn of mounted.compareButtons) {
      btn.onclick = () => {
        const mode = btn.dataset.cameraCompare as PreviewCompareMode | undefined;
        settings = normalizeCameraSettings({ ...settings, compareMode: mode ?? "after" });
        saveCameraPrefs(settings, stage1, selectedInputId);
        syncControls();
      };
    }

    if (mounted.copySetupBtn && mounted.setupCmdInput) {
      mounted.copySetupBtn.onclick = async () => {
        const copied = await copyText(mounted.setupCmdInput!);
        setFeedback(copied ? "Команда настройки скопирована." : "Выделите команду и скопируйте вручную.");
      };
    }

    renderBackendStatus();
    syncControls();

    return {
      refreshStatus,
      detach() {
        if (ui === mounted) {
          detachCurrentUi();
        }
      },
    };
  }

  const onPageHide = () => {
    runGeneration++;
    releaseMediaResources();
    if (customBgSource && "close" in customBgSource) {
      customBgSource.close();
    }
    customBgSource = null;
    void bridge.invoke("camera_stop").catch(() => {});
  };
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("beforeunload", onPageHide);

  return {
    attachUi,
    refreshStatus,
    stop: stopPipeline,
    dispose() {
      runGeneration++;
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onPageHide);
      detachCurrentUi();
      releaseMediaResources();
      if (customBgSource && "close" in customBgSource) {
        customBgSource.close();
      }
      customBgSource = null;
      void bridge.invoke("camera_stop").catch(() => {});
    },
  };
}

export function bindCameraPanel(
  bridge: CameraBridge,
  copyText: (input: HTMLInputElement) => Promise<boolean>,
): CameraPanelHandle {
  const controller = createCameraController(bridge);
  const binding = controller.attachUi(copyText);
  return {
    refreshStatus: () => binding.refreshStatus(),
    stop: () => controller.stop(),
    dispose: () => controller.dispose(),
  };
}
