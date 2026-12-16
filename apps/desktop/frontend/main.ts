import { DEFAULT_APPEARANCE, normalizeAppearance, normalizeVisibility } from "./appearance.js";
import { createCameraController, type CameraUiBinding } from "./camera-ui.js";
import { bindFocusGuide, closeActiveFocusGuide, maybeAutoOpenFocusGuide } from "./guide.js";
import { copySelected, protectionReport, speak } from "./onboarding.js";
import { mountHistoryReview, type HistoryReview, type ReviewHandle, type ReviewSource } from "./history-review.js";

type Privacy = { status: "checking" | "verified" | "unsupported" | "lost" | "visible"; generation: number };
type AccountAccess = { mode: "beta" | "commercial"; policyVersion: string | null; consentRequired: boolean };
type Usage = "live_seconds" | "practice_turns" | "review_jobs" | "document_count" | "text_requests" | "vision_requests" | "embedding_requests";
type Billing = { mode: "beta" | "commercial"; billingEnabled: boolean;
  entitlements: { key: string; endsAt: string; limits: Record<Usage, number>; remaining: Record<Usage, number>; modelKeys: string[] } | null };
type Goal = { id: string; title: string; stage: string; contextId: string | null };
type PreflightIntent = "start" | "resume" | "capture" | "policy";
type Preflight = { permittedUse: true; version: string | null; goalId?: string };
type InputState = { clickThrough: boolean; clickThroughAvailable: boolean; modeShortcut: string; clickThroughShortcut: string; modeShortcutRegistered: boolean;
  clickThroughShortcutRegistered: boolean; hotkeyPrivacy: "unsupported"; reason: string; clickThroughReason: string | null };
type WindowMode = { expanded: boolean; revision: number };
type Context = { title: string | null; revision: string };
type ContextChoice = { id: string; title: string; active: boolean };
type ContextPicker = { context: Context; contexts: ContextChoice[] };
type ModelKind = "speech" | "text" | "vision";
type LatencyMetric = {
  lastMs: number | null; p50Ms: number | null; p95Ms: number | null; sampleCount: number;
  measuredAt: string | null; source: "live-traffic" | "live-benchmark" | "transport-probe" | "offline-fixture";
  boundary: string; mode: string; stale?: boolean; status?: string;
};
type ModelReconciliationNotice = {
  kind: ModelKind; previousKey: string; fallbackKey: string | null; reason: "disabled" | "missing" | "wrong_kind";
};
type ModelProfiles = {
  choices: Record<ModelKind, string | null>;
  defaults: Record<ModelKind, string | null>;
  unavailable?: ModelKind[];
  reconciliationNotices?: ModelReconciliationNotice[];
  models: { key: string; kind: ModelKind; title: string; provider: string; reasoning: "off" | "low" | "medium" | "high";
    enabled?: boolean; features?: string[]; medianFirstTokenMs?: number; fallbacks?: string[] }[];
  latency?: { models?: Record<string, { apiRtt?: LatencyMetric | null; ttft?: LatencyMetric | null }>;
    speech?: { connection?: string; firstWord?: LatencyMetric | null; silenceToFinal?: LatencyMetric | null };
    updatedAt?: string | null };
};
type Meeting = {
  meetingId: string; title: string; startedAtUnixMs: number; state: string;
  epoch: number; contextRevision: string; commandLease: string; canContinue: boolean; canResume?: boolean;
  speechModel?: string; textModel?: string; visionModel?: string;
};
type Active = { meeting?: Meeting | null; startCommandLease: string };
type Summary = { id: string; title: string; startedAt: string; endedAt: string | null; state: string };
type HistoryPage = { meetings: Summary[]; nextCursor: string | null };
type HistorySummary = { state: "not_applicable" | "empty" | "missing" | "pending" | "ready" | "failed" | "outdated"; text?: string };
type AnswerSectionName = "short" | "detail";
type AnswerSection = { section: AnswerSectionName; text: string; outcome?: string };
type Material = { documentId: string; documentName: string; documentVersion: string; fragmentId: string; label: string };
type Materials = { materials?: Material[]; materialsStatus?: "included" | "no_match" | "unavailable" | "not_requested" };
type PreviousTurn = { turnId: string; question: string; answer: string; sections: AnswerSection[]; outcome?: string; materials?: Materials };
type TimelineEvent = Materials & {
  id: string; at: number; type: string; text?: string; lane?: string; kind?: string;
  turnId?: string; outcome?: string; questionId?: string; sourceQuestionId?: string; sections?: AnswerSection[];
};
type Detail = { meeting: Summary; events: TimelineEvent[]; nextCursor: string | null };
type Track = "microphone" | "system";
type Source = { id: string; label: string };
type DesktopEvent = Materials & {
  text?: string; kind?: string; track?: Track; lane?: string; message?: string; enabled?: boolean;
  peak?: number;
  epoch?: number; seq?: number; turnId?: string; sourceQuestionId?: string; textDelta?: string;
  questionId?: string; questionText?: string; outcome?: string;
  model?: string; fallbackIndex?: number; ttftMs?: number; charactersPerSecond?: number;
  speechStatus?: string; apiRttMs?: number;
  recognitionMetric?: string; recognitionMs?: number; fallbackReason?: "deadline" | "cooldown" | "empty" | "provider";
  lostAudioBytes?: number;
  code?: string; requestKind?: string;
  section?: AnswerSectionName; partIndex?: number; sectionOutcome?: string;
};
type Preview = { id: number; dataUrl: string | null };
type Operation = "check-update" | "restore-session" | "browser-login-start" | "browser-login-poll" | "browser-login-cancel" | "password-login" | "request-code" | "confirm-code" | "sign-out" | "context" | "models" | "models-set" |
  "history" | "history-detail" | "history-summary" | "history-delete" | "history-turn" | "history-material" | "summarize" |
  "history-review" | "history-review-request" | "history-event" | "contexts" | "context-activate" |
  "active" | "start" | "resume" | "ask" | "end" | "audio-sources" | "audio-level" | "audio-start" | "audio-stop" |
  "ask-last" | "ask-image" | "set-auto" | "watch-start" | "watch-stop" |
  "account-access" | "account-consent" | "account-goal" | "billing" | "authorize-capture";

interface Bridge {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
    Channel: new <T>() => { onmessage: (data: T) => void };
  };
  event: {
    listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>;
  };
}
declare global { interface Window { __TAURI__: Bridge } }

const { core, event } = window.__TAURI__;
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const surface = byId("surface");
const nav = byId("navigation");
const focusTopbar = byId("focus-topbar");
const windowActions = byId<HTMLDetailsElement>("window-actions");
const focusPreferenceKey = "replika.focus.v1";
const focusShortcuts = [
  { button: "ask-last", label: "last-key", setting: "last-binding", action: "ответить на последний вопрос", digit: "1" },
  { button: "snapshot", label: "capture-key", setting: "shot-binding", action: "сделать снимок области", digit: "2" },
] as const;
type ShortcutModifier = "Shift" | "Alt";
type FocusShortcut = typeof focusShortcuts[number];
const focusPreferences = readFocusPreferences();
let privacy: Privacy = { status: "checking", generation: -1 };
let inputState: InputState | undefined;
let changingInput = false;
let authenticated = false;
let captureApprovedFor = "";
let disposeLogin: (() => void) | undefined;
let stopSpeech: (() => void) | undefined;
let accountAccess: AccountAccess | undefined;
let accountBilling: Billing | undefined;
let accountAvailability = "";
let accountRequests = 0;
let disposePreflight: (() => void) | undefined;
function allowsAccount(): boolean { return privacy.status === "verified" || privacy.status === "visible"; }
let selectedTab: "focus" | "history" = "focus";
let context: Context | undefined;
let contextChoices: ContextChoice[] = [];
let contextsRequest = 0;
let contextBusy = false;
let contextReady = false;
let contextNotice = "";
let contextEpoch = 0;
let lastEndedMeetingId: string | undefined;
let sessionEpoch = 0;
let modelProfiles: ModelProfiles | undefined;
let modelsBusy = false;
let modelSavePending = false;
let modelsRequest = 0;
let modelsNotice = "";
let modelRefreshTimer: number | undefined;
let modelRefreshBackoff = 15_000;
let modelRefreshPending = false;
let modelRefreshSerial = 0;
let active: Active | undefined;
let liveQuestion = "";
let liveAnswer = "";
const liveSections = new Map<AnswerSectionName, AnswerSection & { next: number }>();
let liveTurn = "";
let currentAnswerModel = "";
let currentFallbackIndex: number | undefined;
let currentAnswerTTFT: number | undefined;
let latestAnswerSpeed: number | undefined;
let clientNodeRttMs: number | undefined;
let questionEndToAnswerMs: number | undefined;
let activeTurnOriginPerfMs: number | undefined;
let activeTurnFirstVisibleRecorded = false;
const questionPerfById = new Map<string, number>();
let speechConnections: Record<string, { status: string; rawStatus: string; apiRttMs?: number; lostAudioBytes?: number }> = {};
let lastSpeechRecognition: { lane: string; metric: string; ms: number } | undefined;
let currentFallbackReason: string | undefined;
let activeReviewHandle: ReviewHandle | undefined;
const cameraController = createCameraController(core);
let activeCameraUi: CameraUiBinding | undefined;
let liveOutcome: string | undefined;
let incompleteSectionOutcome: string | undefined;
const previousTurns: PreviousTurn[] = [];
const observedTurns = new Set<string>();
const turnMaterials = new Map<string, Materials>();
let draft = "";
let draftRevision = 0;
let busy = false;
let operationEpoch = 0;
let turnEpoch = 0;
let view = 0;
const lifecycleOps = new Map<"start" | "resume" | "end", Record<string, unknown>>();
const tracks: Track[] = ["microphone", "system"];
const trackName: Record<Track, string> = { microphone: "Микрофон", system: "Системный звук" };
let sources: Record<Track, Source[]> = { microphone: [], system: [] };
let choices: Record<Track, string> = { microphone: "", system: "" };
let playing: Record<Track, boolean> = { microphone: false, system: false };
let transcript: { track: Track; text: string }[] = [];
let audioEpoch = 0;
const audioStatus: Partial<Record<Track, string>> = {};
const audioLevel: Partial<Record<Track, number>> = {};
const liveAudioPeak: Partial<Record<Track, number>> = {};
const pendingAudio = new Set<Track>();
const audioLoss = new Set<Track>();
let preview: Preview | undefined;
let previewExpiry: number | undefined;
let watchTimer: number | undefined;
let watchEpoch = 0;
let watchKey = "";
let watchIdentity = "";
let watchSeq = 0;
let watchReady = false;
let watchRetries = 0;
const watchRetryDelays = [1_500, 3_000, 6_000, 12_000, 15_000];
let lastQuestion: { id: string; text: string } | undefined;
let autoEnabled = false;
let watchTurn = "";
let manualAnswer = false;
let streamStatus = "";
let modeRevision = 0;
let fitTicket = 0;
let pendingModeChanges = 0;
let focusFit: { schedule: () => void; cancel: () => void; dispose: () => void } | undefined;
let lastQuestionEdit = -Infinity;
let composingQuestion = false;
const fitBatchMs = 200;
const questionIdleMs = 650;
const fitStepPx = 24;

function disposeActiveReview(): void {
  activeReviewHandle?.dispose();
  activeReviewHandle = undefined;
}

function clearLiveTelemetry(preserveClientRtt = false): void {
  currentAnswerModel = "";
  currentFallbackIndex = currentAnswerTTFT = latestAnswerSpeed = undefined;
  if (!preserveClientRtt) clientNodeRttMs = undefined;
  questionEndToAnswerMs = activeTurnOriginPerfMs = undefined;
  activeTurnFirstVisibleRecorded = false;
  questionPerfById.clear();
  speechConnections = {};
  lastSpeechRecognition = undefined;
  currentFallbackReason = undefined;
}

function render(template: string): number {
  disposeLogin?.();
  disposeLogin = undefined;
  stopSpeech?.();
  stopSpeech = undefined;
  disposePreflight?.();
  disposePreflight = undefined;
  closeActiveFocusGuide();
  disposeActiveReview();
  activeCameraUi?.detach();
  activeCameraUi = undefined;
  stopFocusFit();
  focusTopbar.replaceChildren();
  windowActions.open = false;
  const element = byId<HTMLTemplateElement>(`${template}-template`);
  surface.dataset.view = template;
  if (template !== "focus") surface.classList.remove("live-focus");
  surface.replaceChildren(element.content.cloneNode(true));
  return ++view;
}

function readFocusPreferences() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(focusPreferenceKey) ?? "null");
  } catch { /* Use defaults if local preferences are unavailable. */ }
  const shortcuts: Record<FocusShortcut["setting"], ShortcutModifier> = {
    "last-binding": stored?.shortcuts?.["last-binding"] === "Alt" ? "Alt" : "Shift",
    "shot-binding": stored?.shortcuts?.["shot-binding"] === "Alt" ? "Alt" : "Shift",
  };
  return { ...normalizeAppearance(stored), expanded: stored?.expanded === true,
    recent: stored?.recent !== false, attachScreenshot: stored?.attachScreenshot === true, shortcuts };
}

function saveFocusPreferences(): void {
  try { localStorage.setItem(focusPreferenceKey, JSON.stringify(focusPreferences)); }
  catch { /* Keep non-sensitive preferences for this run. */ }
}

function drawFocusPreferences(): void {
  const layout = focusPreferences.expanded ? "expanded" : "compact";
  document.documentElement.dataset.theme = focusPreferences.theme;
  document.documentElement.dataset.focusLayout = layout;
  document.documentElement.dataset.focusFont = focusPreferences.font;
  document.documentElement.style.setProperty("--focus-background", `${focusPreferences.background}%`);
  document.documentElement.style.setProperty("--focus-text-visibility", String(focusPreferences.textVisibility / 100));
  byId("size").textContent = focusPreferences.expanded ? "Свернуть" : "Развернуть";
  if (!document.getElementById("focus-settings")) return;
  byId<HTMLSelectElement>("focus-layout").value = layout;
  byId<HTMLSelectElement>("appearance-theme").value = focusPreferences.theme;
  byId<HTMLSelectElement>("focus-font").value = focusPreferences.font;
  byId<HTMLInputElement>("focus-background").value = String(focusPreferences.background);
  byId<HTMLInputElement>("focus-text-visibility").value = String(focusPreferences.textVisibility);
  byId<HTMLOutputElement>("focus-background-value").value = `${focusPreferences.background}%`;
  byId<HTMLOutputElement>("focus-text-visibility-value").value = `${focusPreferences.textVisibility}%`;
  byId<HTMLInputElement>("focus-recent").checked = focusPreferences.recent;
  byId<HTMLInputElement>("attach-screenshot").checked = focusPreferences.attachScreenshot;
  byId("transcript-panel").hidden = !focusPreferences.expanded;
  drawRecentUtterance();
}

function setWindowPreference(mode: WindowMode): void {
  if (mode.revision <= modeRevision) return;
  modeRevision = mode.revision;
  focusPreferences.expanded = mode.expanded;
  saveFocusPreferences();
  drawFocusPreferences();
  startFocusFit();
}

async function changeWindowMode(expanded?: boolean): Promise<void> {
  pendingModeChanges++;
  stopFocusFit();
  try {
    setWindowPreference(await core.invoke<WindowMode>("toggle_mode", expanded === undefined ? {} : { expanded }));
  } catch {
    drawFocusPreferences();
    feedback("Не удалось изменить размер окна.");
  } finally {
    pendingModeChanges--;
    startFocusFit();
  }
}

function stopFocusFit(): void {
  focusFit?.dispose();
  focusFit = undefined;
}

function startFocusFit(): void {
  stopFocusFit();
  if (!authenticated || !allowsAccount() || surface.dataset.view !== "focus" || pendingModeChanges) return;

  const generation = privacy.generation;
  const revision = modeRevision;
  const focus = surface.querySelector<HTMLElement>(".focus")!;
  const scroll = focus.querySelector<HTMLElement>(".focus-scroll")!;
  const content = focus.querySelector<HTMLElement>(".focus-scroll-content")!;
  const chrome = [document.querySelector<HTMLElement>(".topbar")!, focus.querySelector<HTMLElement>(".focus-header")!,
    focus.querySelector<HTMLElement>(".focus-footer")!];
  const dialogs = [...focus.querySelectorAll("dialog")];
  let timer: number | undefined;
  let lastHeight: number | undefined;
  let pending = false;
  let inFlight: { ticket: number; cancelled: boolean } | undefined;
  let disposed = false;

  function queue(delay = fitBatchMs): void {
    if (disposed || timer !== undefined || inFlight || !pending) return;
    timer = window.setTimeout(measure, delay);
  }

  function schedule(): void {
    pending = true;
    queue();
  }

  function cancel(): void {
    if (!inFlight || inFlight.cancelled) return;
    inFlight.cancelled = true;
    void core.invoke("cancel_focus_fit", { ticket: inFlight.ticket }).catch(() => undefined);
  }

  function onReadingOrDialogChange(): void {
    if (scroll.scrollTop > 1 || selectedAnswerBlock() || dialogs.some(dialog => dialog.open)) cancel();
    else schedule();
  }

  function measure(): void {
    timer = undefined;
    // Enlarging the viewport can clamp scrollTop at the bottom. Wait until the
    // reader returns to the top instead of moving the text out from under them.
    if (disposed || composingQuestion || scroll.scrollTop > 1 || selectedAnswerBlock() || dialogs.some(dialog => dialog.open)) return;
    const idle = questionIdleMs - (performance.now() - lastQuestionEdit);
    if (idle > 0) { queue(idle); return; }
    pending = false;
    const hasAnswer = Boolean(liveQuestion && (liveAnswer || liveSections.size));
    if (!hasAnswer && lastHeight === undefined) return;

    // Only measure natural content and non-stretching chrome, not scrollHeight
    // or the current viewport. This avoids feeding a resize back into itself.
    const chromeHeight = chrome.reduce((height, item) => height + item.getBoundingClientRect().height, 0);
    const topbarTop = chrome[0]!.getBoundingClientRect().top;
    const shellInsets = 2 * topbarTop; // Equal margins and border above/below the shell.
    const height = hasAnswer ? Math.ceil((chromeHeight + content.getBoundingClientRect().height + shellInsets) / fitStepPx) * fitStepPx : 1;
    if (lastHeight === height) return;
    const request = { ticket: ++fitTicket, cancelled: false };
    inFlight = request;
    void core.invoke("fit_focus_height", { generation, modeRevision: revision, height, ticket: request.ticket })
      .catch(() => { /* Manual resize and scrolling remain available. */ })
      .finally(() => {
        inFlight = undefined;
        if (!request.cancelled) lastHeight = height;
        queue();
      });
  }

  const observer = new ResizeObserver(schedule);
  for (const item of [...chrome, content]) observer.observe(item, { box: "border-box" });
  const dialogObserver = new MutationObserver(onReadingOrDialogChange);
  for (const dialog of dialogs) dialogObserver.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  scroll.addEventListener("scroll", onReadingOrDialogChange);
  document.addEventListener("selectionchange", onReadingOrDialogChange);
  focusFit = { schedule, cancel, dispose: () => {
    disposed = true;
    cancel();
    observer.disconnect();
    dialogObserver.disconnect();
    scroll.removeEventListener("scroll", onReadingOrDialogChange);
    document.removeEventListener("selectionchange", onReadingOrDialogChange);
    window.clearTimeout(timer);
  } };
}

function feedback(text: string): void {
  const settings = document.querySelector<HTMLDialogElement>("#focus-settings[open]");
  const item = document.getElementById(settings ? "settings-feedback" : "feedback");
  if (item) item.textContent = text;
}

class UnconfirmedAnswerError extends Error {}

function failure(error: unknown): { code?: string; message: string } {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return { code: "code" in error && typeof error.code === "string" ? error.code : undefined, message: error.message };
  }
  return { message: "Не удалось выполнить операцию." };
}

function clearSession(): void {
  closeActiveFocusGuide();
  disposeActiveReview();
  stopModelRefresh();
  stopFocusFit();
  authenticated = false;
  captureApprovedFor = "";
  accountAccess = accountBilling = undefined;
  accountAvailability = "";
  ++accountRequests;
  disposePreflight?.();
  disposePreflight = undefined;
  context = undefined;
  contextChoices = [];
  contextsRequest++;
  contextBusy = false;
  contextReady = false;
  contextNotice = "";
  contextEpoch++;
  lastEndedMeetingId = undefined;
  sessionEpoch++;
  modelsRequest++;
  modelsBusy = false;
  modelSavePending = false;
  modelProfiles = undefined;
  modelsNotice = "";
  active = undefined;
  liveQuestion = liveAnswer = draft = "";
  clearLiveTelemetry();
  liveSections.clear();
  clearPreviousTurns();
  clearMaterials();
  selectedTab = "focus";
  busy = false;
  operationEpoch++;
  turnEpoch++;
  lifecycleOps.clear();
  sources = { microphone: [], system: [] };
  choices = { microphone: "", system: "" };
  resetAudio();
  forgetPreview();
  resetWatch();
  nav.hidden = true;
}

function onError(error: unknown): void {
  if (!allowsAccount()) return;
  // The Focus stream status already reports this error and recovery action.
  if (error instanceof UnconfirmedAnswerError && selectedTab === "focus" && streamStatus === error.message) return;
  const info = failure(error);
  if (authenticated && ["unauthenticated", "unauthorized", "forbidden", "session-expired", "runtime-unavailable"].includes(info.code ?? "")) {
    clearSession();
    showLogin();
  }
  feedback(info.message);
}

async function call<T>(op: Operation, args: Record<string, unknown> = {}, delta?: (value: DesktopEvent) => void): Promise<T> {
  const generation = privacy.generation;
  if (!allowsAccount()) throw { code: "privacy-unavailable", message: "Защита окна недоступна." };
  const partial = new core.Channel<DesktopEvent>();
  partial.onmessage = (value) => {
    if (allowsAccount() && privacy.generation === generation) {
      delta?.(value);
    }
  };
  const result = await core.invoke<T>("operate", { generation, op, args, partial });
  if (privacy.generation !== generation) throw { code: "privacy-unavailable", message: "Защита окна недоступна." };
  return result;
}

async function readActive(): Promise<Active> {
  const startedAt = performance.now();
  const result = await call<Active>("active");
  const rtt = performance.now() - startedAt;
  if (Number.isFinite(rtt) && rtt >= 0) clientNodeRttMs = Math.round(rtt);
  return result.meeting?.state === "closed" ? { ...result, meeting: null } : result;
}

async function run(action: () => Promise<void>, interruptAnswer = false): Promise<void> {
  if (busy && !(interruptAnswer && manualAnswer)) return;
  if (interruptAnswer && manualAnswer) {
    turnEpoch++;
    manualAnswer = false;
    liveOutcome = "cancelled";
    announceLiveStatus("Ответ прерван.");
  }
  const generation = privacy.generation;
  const epoch = ++operationEpoch;
  busy = true;
  feedback("");
  try { await action(); }
  catch (error) { if (generation === privacy.generation && epoch === operationEpoch) onError(error); }
  finally { if (generation === privacy.generation && epoch === operationEpoch) busy = false; }
}

function showNeutral(): void {
  // Tear down the old login and replace all previous account/meeting DOM on loss
  // or re-check. The login transition may reuse this new, neutral portrait.
  render("onboarding");
  const stage = surface.querySelector<HTMLElement>(".onboarding")!;
  stage.dataset.protection = privacy.status;
  const status = byId("protection-status");
  const title = byId("protection-title");
  const announcement = byId("protection-announcement");
  const actions = byId("protection-actions");
  const result = privacy.status === "lost"
    ? ["Защита потеряна", "Защита окна больше не подтверждается", "Я скрыл данные и остановил локальный захват. Проверьте защиту ещё раз или продолжите в видимом окне."]
    : privacy.status === "unsupported"
    ? ["Защита не подтверждена", "Окно может быть видно", "Я не смог подтвердить, что система исключает окно из захвата. Окно может попасть в запись или демонстрацию экрана."]
    : privacy.status === "visible"
    ? ["Видимое окно", "Продолжаем без защиты окна", "Окно может попасть в запись или демонстрацию экрана."]
    : privacy.status === "verified"
    ? ["Проверка пройдена", "Защита окна подтверждена", "Поддерживаемый режим защиты активен. Он не охватывает все способы захвата экрана."]
    : ["Проверка окна", "Сначала проверим защиту", "Привет! Я проверю, поддерживает ли ваша система исключение окна из захвата экрана."];
  [status.textContent, title.textContent] = result;
  announcement.textContent = result.slice(0, 2).join(". ");
  stopSpeech = speak(byId("protection-speech"), result[2]);

  if (privacy.status !== "unsupported" && privacy.status !== "lost") return;
  actions.hidden = false;
  const generation = privacy.generation;
  const retry = byId<HTMLButtonElement>("retry-protection");
  const accept = byId<HTMLButtonElement>("accept-visible");
  const message = byId("protection-feedback");
  const report = byId<HTMLInputElement>("protection-report");
  report.value = protectionReport(privacy.status, appVersion);
  byId("copy-protection-report").onclick = async () => {
    message.textContent = await copySelected(report) ? "Технический отчёт скопирован." : "Отчёт выделен. Нажмите Ctrl+C для копирования.";
  };
  retry.onclick = () => void retryProtection(retry, accept);
  accept.onclick = async () => {
    retry.disabled = accept.disabled = true;
    try { updatePrivacy(await core.invoke<Privacy>("accept_visible_window", { generation })); }
    catch { if (generation === privacy.generation) message.textContent = "Не удалось продолжить. Повторите проверку."; }
    finally { retry.disabled = accept.disabled = false; }
  };
  title.focus();
}

async function retryProtection(button: HTMLButtonElement, other?: HTMLButtonElement): Promise<void> {
  const generation = privacy.generation;
  button.disabled = true;
  if (other) other.disabled = true;
  try { updatePrivacy(await core.invoke<Privacy>("retry_privacy", { generation })); }
  catch {
    if (generation === privacy.generation) {
      const output = document.getElementById("protection-feedback");
      if (output) output.textContent = "Не удалось запустить проверку. Попробуйте ещё раз.";
      else feedback("Не удалось запустить проверку. Попробуйте ещё раз.");
    }
  } finally {
    button.disabled = false;
    if (other) other.disabled = false;
  }
}

let appVersion = "";
let updateChecked = false;

async function checkForDesktopUpdate(generation: number): Promise<void> {
  if (updateChecked || !appVersion) return;
  updateChecked = true;
  try {
    const info = await call<{ updateAvailable?: boolean; latestVersion?: string }>("check-update", { currentVersion: appVersion });
    if (generation !== privacy.generation || !allowsAccount()) return;
    if (info?.updateAvailable && info.latestVersion) {
      const banner = document.getElementById("update-banner");
      const text = document.getElementById("update-banner-text");
      const downloadBtn = document.getElementById("update-banner-download");
      const dismissBtn = document.getElementById("update-banner-dismiss");
      if (banner && text && downloadBtn && dismissBtn) {
        text.textContent = `Доступна версия ${info.latestVersion}`;
        downloadBtn.onclick = () => { void core.invoke("open_download_page").catch(() => undefined); };
        dismissBtn.onclick = () => { banner.hidden = true; };
        banner.hidden = false;
      }
    }
  } catch { /* Update check is best-effort and never blocks usage. */ }
}

function updatePrivacy(next: Privacy): void {
  if (next.generation <= privacy.generation) return;
  privacy = next;
  clearSession();
  byId("end-meeting").hidden = true;
  byId("visible-window-warning").hidden = next.status !== "visible";
  showNeutral();
  if (allowsAccount()) {
    void tryRestoreOrLogin(next.generation, next.status === "verified" && Boolean(appVersion));
    void checkForDesktopUpdate(next.generation);
  } else {
    void cameraController.stop();
  }
}

async function tryRestoreOrLogin(generation: number, announceResult: boolean): Promise<void> {
  const result = call<{ restored?: boolean }>("restore-session").catch(() => undefined);
  // Keep the real success state readable while restoring, without delaying
  // clients that request reduced motion or already saw a visible-window notice.
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [restored] = await Promise.all([result, announceResult && !reducedMotion
    ? new Promise<void>(resolve => window.setTimeout(resolve, 950)) : undefined]);
  if (generation !== privacy.generation || !allowsAccount()) return;
  if (!restored?.restored) {
    showLogin();
    return;
  }
  authenticated = true;
  showFocus();
  await refreshFocus();
}

function showLogin(): void {
  byId("end-meeting").hidden = true;
  if (surface.dataset.view !== "onboarding") render("onboarding");
  else {
    disposeLogin?.();
    stopSpeech?.();
  }
  const token = ++view;
  const generation = privacy.generation;
  const stage = surface.querySelector<HTMLElement>(".onboarding")!;
  stage.classList.add("onboard-compact");
  stage.dataset.protection = privacy.status;
  byId("protection-step").hidden = true;
  byId("login-step").hidden = false;
  stopSpeech = speak(byId("login-speech"), privacy.status === "visible"
    ? "Продолжаем в видимом окне. Войдите в свой аккаунт."
    : "Теперь войдите в аккаунт — выберите удобный способ.");
  const email = byId<HTMLInputElement>("email");
  const passwordEmail = byId<HTMLInputElement>("password-email");
  const code = byId<HTMLInputElement>("code");
  const password = byId<HTMLInputElement>("account-password");
  const title = byId("login-title");
  const description = byId("login-description");
  const emailForm = byId<HTMLFormElement>("email-form");
  const codeForm = byId<HTMLFormElement>("code-form");
  const passwordForm = byId<HTMLFormElement>("password-form");
  const browserWait = byId("browser-login-wait");
  const browserLink = byId<HTMLInputElement>("browser-link");
  const copyLink = byId<HTMLButtonElement>("copy-browser-link");
  const methods = {
    code: byId<HTMLButtonElement>("code-method"),
    browser: byId<HTMLButtonElement>("browser-login"),
    password: byId<HTMLButtonElement>("password-method"),
  };
  const controls = ["request-code", "submit-code", "resend-code", "edit-email", "submit-password"];
  let requestedFor = "";
  let browserAttempt: { id: string; abort: AbortController; linkReady: boolean } | undefined;
  let submitting = false;
  const isCurrent = () => token === view && generation === privacy.generation;
  const browserArgs = (id: string) => ({ attemptId: id });

  const cancelBrowser = async (): Promise<void> => {
    const current = browserAttempt;
    browserAttempt = undefined;
    current?.abort.abort();
    browserLink.value = "";
    browserWait.hidden = true;
    copyLink.hidden = true;
    if (current && generation === privacy.generation) {
      await call("browser-login-cancel", browserArgs(current.id));
    }
  };
  disposeLogin = () => {
    browserAttempt?.abort.abort();
    browserAttempt = undefined;
    password.value = code.value = browserLink.value = "";
  };
  const setMethod = (method: keyof typeof methods): void => {
    for (const [key, button] of Object.entries(methods)) button.setAttribute("aria-pressed", String(key === method));
    code.value = password.value = "";
    emailForm.hidden = method !== "code" || Boolean(requestedFor);
    codeForm.hidden = method !== "code" || !requestedFor;
    passwordForm.hidden = method !== "password";
    browserWait.hidden = method !== "browser";
    description.textContent = method === "browser" ? "Подтвердите вход в личном кабинете."
      : method === "password" ? "Используйте пароль, который задали в кабинете."
      : requestedFor ? `Введите код, отправленный на ${requestedFor}.` : "Получите код на почту вашего аккаунта.";
  };

  const submit = async (action: () => Promise<void>): Promise<void> => {
    if (submitting) return;
    submitting = true;
    const buttons = [...Object.values(methods), ...controls.map(id => byId<HTMLButtonElement>(id))];
    for (const button of buttons) button.disabled = true;
    feedback("");
    try { await action(); }
    catch (error) { if (isCurrent()) feedback(failure(error).message); }
    finally {
      submitting = false;
      if (isCurrent()) for (const button of buttons) button.disabled = false;
    }
  };

  const finish = async (): Promise<void> => {
    if (!isCurrent()) return;
    browserAttempt?.abort.abort();
    browserAttempt = undefined;
    authenticated = true;
    showFocus();
    await refreshFocus();
  };

  byId("cancel-browser-login").onclick = () => void submit(async () => {
    await cancelBrowser();
    if (!isCurrent()) return;
    setMethod("code");
    feedback("Ожидание входа через браузер отменено.");
    methods.code.focus();
  });
  methods.code.onclick = () => void submit(async () => {
    await cancelBrowser();
    if (!isCurrent()) return;
    setMethod("code");
    (requestedFor ? code : email).focus();
  });
  methods.password.onclick = () => void submit(async () => {
    await cancelBrowser();
    if (!isCurrent()) return;
    passwordEmail.value = email.value;
    setMethod("password");
    passwordEmail.focus();
  });
  methods.browser.onclick = () => {
    if (submitting || browserAttempt) return;
    const current = { id: crypto.randomUUID(), abort: new AbortController(), linkReady: false };
    browserAttempt = current;
    const stillWaiting = () => isCurrent() && browserAttempt === current && !current.abort.signal.aborted;
    setMethod("browser");
    byId("browser-link-panel").hidden = true;
    copyLink.hidden = true;
    feedback("Создаём ссылку для входа…");
    void (async () => {
      try {
        const started = await call<{ handoffId: string; expiresInSec: number }>("browser-login-start", browserArgs(current.id));
        if (!stillWaiting()) return;
        const launch = { generation, handoffId: started.handoffId };
        const url = await core.invoke<string>("browser_login_url", launch);
        if (!stillWaiting()) return;
        browserLink.value = url;
        current.linkReady = true;
        byId("browser-link-panel").hidden = copyLink.hidden = false;
        void core.invoke("open_browser_login", launch).catch(() => {
          if (stillWaiting()) feedback("Не удалось открыть браузер. Скопируйте ссылку и вставьте её вручную.");
        });
        feedback("Подтвердите вход в браузере. Если вкладка не открылась, скопируйте ссылку.");
        const deadline = Date.now() + started.expiresInSec * 1000;
        while (stillWaiting() && Date.now() < deadline) {
          await waitForBrowserPoll(current.abort.signal);
          if (!stillWaiting()) return;
          const result = await call<{ status: "pending" | "approved" }>("browser-login-poll", browserArgs(current.id));
          if (!stillWaiting()) return;
          if (result.status === "approved") {
            await finish();
            return;
          }
        }
        if (stillWaiting()) {
          await cancelBrowser();
          if (!isCurrent()) return;
          setMethod("code");
          feedback("Время ожидания истекло. Запросите новую ссылку.");
        }
      } catch (error) {
        if (!stillWaiting()) return;
        await cancelBrowser().catch(() => undefined);
        if (!isCurrent()) return;
        setMethod("code");
        feedback(failure(error).message);
      }
    })();
  };
  copyLink.onclick = async () => {
    if (!browserAttempt?.linkReady) return;
    const current = browserAttempt;
    const copied = await copySelected(browserLink);
    if (isCurrent() && browserAttempt === current) {
      feedback(copied ? "Ссылка скопирована. Откройте её в браузере." : "Ссылка выделена. Нажмите Ctrl+C для копирования.");
    }
  };
  emailForm.onsubmit = event => {
    event.preventDefault();
    void submit(async () => {
      const address = email.value.trim();
      await call("request-code", { email: address });
      if (!isCurrent()) return;
      requestedFor = address;
      setMethod("code");
      code.focus();
    });
  };
  byId("resend-code").onclick = () => void submit(async () => {
    await call("request-code", { email: requestedFor });
    if (!isCurrent()) return;
    code.value = "";
    code.focus();
    feedback("Запрошен новый код.");
  });
  byId("edit-email").onclick = () => {
    if (submitting) return;
    requestedFor = "";
    setMethod("code");
    feedback("");
    email.focus();
  };
  codeForm.onsubmit = event => {
    event.preventDefault();
    void submit(async () => {
      const value = code.value.trim();
      code.value = "";
      await call("confirm-code", { email: requestedFor, code: value });
      await finish();
    });
  };
  passwordForm.onsubmit = event => {
    event.preventDefault();
    void submit(async () => {
      const value = password.value;
      password.value = "";
      await call("password-login", { email: passwordEmail.value.trim(), password: value });
      await finish();
    });
  };
  byId("open-registration").onclick = () => void openCabinet("register");
  title.focus();
}

function waitForBrowserPoll(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = window.setTimeout(finish, 1_500);
    function finish(): void {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}

function select(tab: "focus" | "history"): void {
  selectedTab = tab;
  nav.hidden = false;
  for (const name of ["focus", "history"] as const) {
    const button = byId(`${name}-tab`);
    if (name === tab) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

function drawFocus(): void {
  const restorePosition = preserveReadingPosition();
  const meeting = active?.meeting;
  byId("context-title").textContent = meeting?.title ?? context?.title ?? "Контекст не выбран на сайте";
  const picker = byId<HTMLSelectElement>("context-picker");
  picker.replaceChildren(new Option(contextChoices.length ? "Выберите контекст" : "Контекстов пока нет", ""));
  for (const choice of contextChoices) picker.add(new Option(choice.title, choice.id));
  picker.value = contextChoices.find(choice => choice.active)?.id ?? "";
  picker.disabled = contextBusy || Boolean(active?.meeting) || !contextChoices.length;
  byId<HTMLButtonElement>("refresh-context-list").disabled = contextBusy;
  byId("context-list-status").textContent = contextBusy ? "Обновляем контекст…" : contextNotice || (contextChoices.length ? "Выбор применяется к следующим встречам." : "Создайте контекст в кабинете, затем обновите список.");
  byId("meeting-title").textContent = meeting?.title || "Фокус";
  byId("models-next-meeting-warning").hidden = !meeting;
  byId("verified-protection").hidden = privacy.status !== "verified";
  byId("authorize-capture").hidden = !meeting?.canContinue || captureApprovedFor === meetingKey(meeting);
  drawAccountState();
  drawMeetingModelStatus();
  setStatus("meeting-state", !active ? "Проверяем текущую встречу…"
    : !meeting ? "Готово к проверке перед встречей"
    : meeting.canContinue ? "Встреча идёт" : "Встреча активна, но безопасное продолжение недоступно");
  byId("open-meeting-models").hidden = !active || Boolean(meeting);
  byId("start-meeting").hidden = Boolean(!context || !active || meeting);
  byId<HTMLButtonElement>("start-meeting").disabled = modelSavePending || contextBusy || !contextReady || Boolean(accountAccess?.consentRequired);
  byId<HTMLButtonElement>("confirm-replace").disabled = modelSavePending || contextBusy || !contextReady || !context;
  byId("focus-guide-slot").hidden = !active || Boolean(meeting);
  if (active && !meeting && !accountAccess?.consentRequired) maybeAutoOpenFocusGuide();
  byId("resume-meeting").hidden = !meeting?.canResume || meeting.canContinue;
  byId("replace-meeting").hidden = !meeting || meeting.canContinue || !context;
  byId("open-ended-history").hidden = !lastEndedMeetingId || Boolean(meeting);
  byId("end-meeting").hidden = !meeting;
  byId("focus-context").hidden = Boolean(meeting?.canContinue);
  byId("ask-form").hidden = !meeting?.canContinue;
  surface.classList.toggle("live-focus", Boolean(meeting?.canContinue));
  byId("audio-controls").hidden = false;
  byId("auto").hidden = !meeting?.canContinue;
  byId("live-actions").hidden = !meeting?.canContinue;
  drawLiveActions();
  drawAudio();
  byId("turn").hidden = !liveQuestion;
  const question = byId("last-question");
  if (question.textContent !== liveQuestion) question.textContent = liveQuestion;
  drawLiveAnswer();
  restorePosition?.();
}

function selectedAnswerBlock(): HTMLElement | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return;
  for (const node of [selection.focusNode, selection.anchorNode]) {
    const element = node instanceof Element ? node : node?.parentElement;
    const block = element?.closest<HTMLElement>("#turn > :not(h2):not([hidden])");
    if (block) return block;
  }
}

function preserveReadingPosition(): (() => void) | undefined {
  const scroll = surface.querySelector<HTMLElement>(".focus-scroll")!;
  const selected = selectedAnswerBlock();
  const scrolled = scroll.scrollTop > 1;
  if (!selected && !scrolled) return;
  const viewport = scroll.getBoundingClientRect();
  // Use stable answer sections as anchors even on webviews without CSS scroll
  // anchoring. In particular, the short section can appear above the detail.
  const answers = scroll.querySelectorAll<HTMLElement>("#turn > :not(h2):not([hidden])");
  for (const item of [selected, ...answers, byId("last-question")]) {
    if (!item || (!scrolled && item !== selected)) continue;
    const bounds = item.getBoundingClientRect();
    if (!bounds.height || bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) continue;
    const offset = bounds.top - viewport.top;
    return () => {
      if (item.getClientRects().length) {
        const moved = item.getBoundingClientRect().top - scroll.getBoundingClientRect().top - offset;
        if (Math.abs(moved) >= 1) scroll.scrollTop += moved;
      }
    };
  }
  return undefined;
}

function drawAnswerText(element: Element, value: string): void {
  const text = element.firstChild;
  if (!(text instanceof Text)) {
    if (value) element.append(document.createTextNode(value));
  } else if (text.data !== value) {
    if (value.startsWith(text.data)) text.appendData(value.slice(text.length));
    else text.data = value;
  }
}

function drawLiveAnswer(): void {
  byId("previous-turns").hidden = previousTurns.length === 0;
  byId("focus-empty").hidden = Boolean(!active?.meeting?.canContinue || liveQuestion);
  const fallback = byId("answer");
  drawAnswerText(fallback, liveAnswer);
  fallback.hidden = !liveAnswer || [...liveSections.values()].some(section => Boolean(section.text));
  for (const name of ["short", "detail"] as const) {
    const container = byId(`${name}-answer`);
    const section = liveSections.get(name);
    const body = container.querySelector(".answer")!;
    const status = container.querySelector<HTMLElement>(".muted")!;
    container.hidden = !section?.text;
    drawAnswerText(body, section?.text ?? "");
    const outcome = section?.outcome ? partialAnswer[section.outcome] : undefined;
    if (status.textContent !== (outcome ?? "")) status.textContent = outcome ?? "";
    status.hidden = !outcome;
  }
  const hasText = Boolean(liveAnswer || liveSections.size);
  byId("answer-status").classList.toggle("visually-hidden", hasText);
  const materials = byId("answer-materials");
  materials.hidden = !hasText || !materials.childElementCount;
}

function drawLiveLatencySummary(): void {
  const summary = document.getElementById("live-latency-summary");
  if (!summary) return;
  const clientRtt = clientNodeRttMs !== undefined ? `${Math.round(clientNodeRttMs)} мс (client-monotonic)` : "нет данных";
  const q2a = questionEndToAnswerMs !== undefined ? `${Math.round(questionEndToAnswerMs)} мс (client-monotonic)` : "нет данных";
  const ttft = currentAnswerTTFT !== undefined ? `${Math.round(currentAnswerTTFT)} мс (node-monotonic)` : "нет данных";
  summary.textContent = `Клиент→Node RTT: ${clientRtt} · Вопрос → первый ответ: ${q2a} · Последний TTFT: ${ttft}`;
}

function drawMeetingModelStatus(): void {
  const status = document.getElementById("meeting-model-status");
  if (!status) return;
  const speech = Object.entries(speechConnections).map(([lane, item]) =>
    `${lane === "me" || lane === "microphone" ? "Микрофон" : "Системный звук"}: ${item.status}` +
    (item.lostAudioBytes ? ` · потеряно ${item.lostAudioBytes} байт` : "") +
    (item.apiRttMs !== undefined && Number.isFinite(item.apiRttMs) && item.apiRttMs >= 0 ? ` · WebSocket RTT ${Math.round(item.apiRttMs)} мс` : "")).join("; ");
  const recognized = lastSpeechRecognition ? `${lastSpeechRecognition.lane === "me" || lastSpeechRecognition.lane === "microphone" ? "Микрофон" : "Системный звук"}: ` +
    `${lastSpeechRecognition.metric === "silenceToFinal" ? "сигнал тишины → финал" : "первое слово"} ${Math.round(lastSpeechRecognition.ms)} мс (engine-only)` : "";
  const clientRtt = clientNodeRttMs !== undefined ? `Клиент→Node RTT ${Math.round(clientNodeRttMs)} мс` : "";
  const displayModel = modelProfiles?.models.find((model) => model.key === currentAnswerModel)?.title ?? currentAnswerModel;
  const answer = displayModel ? `Ответ: ${displayModel}${currentFallbackIndex ? ` · резерв №${currentFallbackIndex + 1}` : ""}` : "";
  const fallbackLabels: Record<string, string> = { deadline: "истёк срок ожидания", cooldown: "таймаут резерва", empty: "пустой ответ", provider: "ошибка провайдера" };
  const fallback = currentFallbackReason ? `Причина резерва: ${fallbackLabels[currentFallbackReason] ?? "неизвестно"}` : "";
  const timing = currentAnswerTTFT !== undefined ? `TTFT ${Math.round(currentAnswerTTFT)} мс` : "";
  const endToEnd = questionEndToAnswerMs !== undefined ? `Вопрос → первый ответ ${Math.round(questionEndToAnswerMs)} мс` : "";
  const speed = latestAnswerSpeed !== undefined ? `${Math.round(latestAnswerSpeed)} символов/с` : "";
  status.textContent = [speech, recognized, clientRtt, answer, fallback, timing, endToEnd, speed].filter(Boolean).join(" · ");
  status.hidden = !status.textContent;
  drawSpeechMeasurements();
  drawLiveLatencySummary();
}

function clearPreviousTurns(): void {
  previousTurns.length = 0;
  observedTurns.clear();
  liveOutcome = undefined;
  const dialog = document.getElementById("previous-turns-dialog") as HTMLDialogElement | null;
  if (dialog?.open) dialog.close();
  document.getElementById("previous-turns-list")?.replaceChildren();
  document.getElementById("previous-turn-detail")?.replaceChildren();
}

function beginLiveTurn(question: string, turnId = "", originPerfMs?: number): void {
  if (liveQuestion) {
    const attribution = turnMaterials.get(liveTurn);
    previousTurns.push({ turnId: liveTurn, question: liveQuestion, answer: liveAnswer,
      sections: [...liveSections.values()].map(({ section, text, outcome }) => ({ section, text, outcome })),
      outcome: liveOutcome,
      materials: attribution ? { ...attribution, materials: attribution.materials?.map(ref => ({ ...ref })) } : undefined });
  }
  liveQuestion = question;
  liveTurn = turnId;
  currentAnswerModel = ""; currentFallbackIndex = currentAnswerTTFT = latestAnswerSpeed = undefined;
  currentFallbackReason = undefined;
  questionEndToAnswerMs = undefined;
  activeTurnOriginPerfMs = originPerfMs;
  activeTurnFirstVisibleRecorded = false;
  if (turnId) observedTurns.add(turnId);
  liveAnswer = "";
  liveOutcome = undefined;
  incompleteSectionOutcome = undefined;
  liveSections.clear();
  streamStatus = "";
  announceLiveStatus("Готовим ответ.");
}

function setStatus(id: string, text: string): void {
  const status = byId(id);
  if (status.textContent !== text) status.textContent = text;
}

function announceLiveStatus(text: string): void {
  if (authenticated && selectedTab === "focus") byId("answer-status").textContent = text;
}

function answerStatus(outcome?: string): string {
  switch (outcome) {
    case "done": return "Ответ готов.";
    case "cancelled": return "Ответ отменён.";
    case "superseded": return "Ответ заменён другим.";
    case "failed": return "Не удалось завершить ответ из-за ошибки.";
    default: return "Ответ завершился не полностью.";
  }
}

function appendPreviousTurns(): void {
  const list = byId("previous-turns-list");
  for (let index = list.childElementCount; index < previousTurns.length; index++) {
    const item = previousTurns[index]!;
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = item.question;
    button.dataset.turnId = item.turnId;
    button.onclick = () => {
      for (const other of list.querySelectorAll("button")) other.removeAttribute("aria-current");
      button.setAttribute("aria-current", "true");
      drawPreviousTurn(item);
    };
    row.append(button);
    list.append(row);
  }
}

function drawPreviousTurn(item: PreviousTurn): void {
  const detail = byId("previous-turn-detail");
  const heading = document.createElement("h3");
  heading.className = "question";
  heading.textContent = item.question;
  detail.replaceChildren(heading);
  detail.dataset.turnId = item.turnId;
  if (item.answer && !item.sections.some(section => Boolean(section.text))) {
    const plain = document.createElement("p");
    plain.className = "answer";
    plain.textContent = item.answer;
    detail.append(plain);
  }
  for (const name of ["short", "detail"] as const) {
    const section = item.sections.find(section => section.section === name);
    if (!section?.text) continue;
    const block = document.createElement("section");
    block.className = "answer-section";
    block.dataset.section = name;
    const label = document.createElement("h3");
    label.textContent = name === "short" ? "Короткий ответ" : "Полный ответ";
    const body = document.createElement("p");
    body.className = "answer";
    body.textContent = section.text;
    block.append(label, body);
    const outcome = section.outcome && partialAnswer[section.outcome];
    if (outcome) {
      const status = document.createElement("p");
      status.className = "muted";
      status.textContent = outcome;
      block.append(status);
    }
    detail.append(block);
  }
  if (item.outcome !== "done") {
    const status = document.createElement("p");
    status.className = "muted";
    status.textContent = (item.outcome && partialAnswer[item.outcome]) || "Завершение ответа не подтверждено. Сохранён доступный текст.";
    detail.append(status);
  }
  const materials = document.createElement("div");
  renderMaterials(materials, item.materials);
  detail.append(materials);
}

function bindPreviousTurns(): void {
  const dialog = byId<HTMLDialogElement>("previous-turns-dialog");
  const trigger = byId<HTMLButtonElement>("previous-turns");
  trigger.onclick = () => {
    appendPreviousTurns();
    const list = byId("previous-turns-list");
    const buttons = list.querySelectorAll<HTMLButtonElement>("button");
    buttons.item(buttons.length - 1)?.click();
    dialog.hidden = false;
    dialog.showModal();
    list.scrollTop = list.scrollHeight;
  };
  dialog.onclose = () => {
    dialog.hidden = true;
    refreshCompositor();
    trigger.focus({ preventScroll: true });
  };
}

function applyAnswerDelta(value: DesktopEvent): void {
  const text = value.textDelta ?? value.text ?? "";
  if (!activeTurnFirstVisibleRecorded && text.trim().length > 0) {
    activeTurnFirstVisibleRecorded = true;
    if (activeTurnOriginPerfMs !== undefined) {
      const elapsed = performance.now() - activeTurnOriginPerfMs;
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        questionEndToAnswerMs = Math.round(elapsed);
        drawMeetingModelStatus();
      }
    }
  }
  const name = value.section;
  if (name !== "short" && name !== "detail") { liveAnswer += text; return; }
  const section = liveSections.get(name) ?? { section: name, text: "", next: 0 };
  if (text && value.partIndex === section.next) { section.text += text; section.next++; }
  const outcome = value.sectionOutcome ?? (value.kind === "sectionEnded" ? value.outcome : undefined);
  if (outcome) section.outcome = outcome;
  if (outcome && outcome !== "done") incompleteSectionOutcome ??= outcome;
  if (section.text) liveSections.set(name, section);
}

function renderMaterials(container: HTMLElement, attribution?: Materials, open?: (ref: Material, output: HTMLElement) => Promise<void>): void {
  container.replaceChildren();
  const refs = attribution?.materials;
  const note = document.createElement("p");
  note.className = "muted";
  if (refs?.length) {
    note.textContent = "Передано модели (фрагменты отправлены в запрос; это не подтверждает цитирование в ответе)";
    const list = document.createElement("ul");
    for (const ref of refs) {
      const row = document.createElement("li");
      row.textContent = `${ref.documentName} · версия ${ref.documentVersion} · фрагмент ${ref.fragmentId}`;
      if (open) {
        const button = document.createElement("button");
        button.textContent = "К материалу";
        const output = document.createElement("p");
        output.hidden = true;
        output.className = "answer";
        button.onclick = () => {
          if (!output.hidden) { output.hidden = true; output.textContent = ""; return; }
          void run(async () => open(ref, output));
        };
        row.append(button, output);
      }
      list.append(row);
    }
    container.append(note, list);
  } else if (attribution?.materialsStatus === "unavailable" || attribution?.materialsStatus === "no_match") {
    note.textContent = attribution.materialsStatus === "unavailable"
      ? "Поиск по материалам был недоступен." : "Подходящие фрагменты не переданы.";
    container.append(note);
  }
  container.hidden = !container.childElementCount;
}

function clearMaterials(): void {
  liveTurn = "";
  turnMaterials.clear();
}

function drawLiveMaterials(): void {
  if (selectedTab === "focus" && authenticated) {
    const container = byId("answer-materials");
    renderMaterials(container, turnMaterials.get(liveTurn));
    if (!liveAnswer && !liveSections.size) container.hidden = true;
  }
}

async function submitLifecycle(op: "start" | "resume" | "end",
  prepare: () => Promise<Record<string, unknown> | undefined>): Promise<boolean> {
  const args = lifecycleOps.get(op) ?? await prepare();
  if (!args) return false;
  lifecycleOps.set(op, args);
  try {
    const result = await call<Meeting>(op, args);
    if (op !== "end" && result?.canContinue) captureApprovedFor = meetingKey(result);
    lifecycleOps.delete(op);
    return true;
  } catch (error) {
    if (failure(error).code === "unavailable") {
      throw { code: "unavailable", message: "Сервер не подтвердил результат. При повторе будет отправлена та же команда." };
    }
    lifecycleOps.delete(op);
    if (failure(error).code === "conflict") {
      await refreshFocus();
      feedback("Команда больше не действует. Проверьте текущее состояние встречи.");
      return false;
    }
    throw error;
  }
}

const usageLabels: Record<Usage, string> = {
  live_seconds: "Звук", practice_turns: "Ходы тренировки", review_jobs: "Разборы",
  document_count: "Документы", text_requests: "Запросы с текстом",
  vision_requests: "Запросы со снимками", embedding_requests: "Индексация фрагментов",
};
const modelLabels: Record<ModelKind, string> = { speech: "Распознавание", text: "Ответы", vision: "Снимки" };

function validateAccess(result: AccountAccess): AccountAccess {
  if (result?.mode === "beta" && result.policyVersion === null && result.consentRequired === false) return result;
  if (result?.mode === "commercial" && typeof result.policyVersion === "string" &&
      result.policyVersion.length > 0 && typeof result.consentRequired === "boolean") return result;
  throw { code: "protocol", message: "Сервер не подтвердил версию условий." };
}

function drawAccountState(): void {
  const panel = document.getElementById("account-access-panel");
  if (!panel) return;
  const commercial = accountAccess?.mode === "commercial";
  const pendingLegal = Boolean(accountAccess?.consentRequired);
  const grant = accountBilling?.entitlements;
  panel.hidden = Boolean(active?.meeting?.canContinue && !pendingLegal);
  byId("review-policy").hidden = !pendingLegal;
  byId("access-billing").hidden = accountAccess?.mode === "beta";
  const expiry = grant ? Date.parse(grant.endsAt) : NaN;
  const pricing = accountAvailability || (commercial && !accountBilling ? "Проверяем тариф и лимиты…"
    : !commercial ? "Перед встречей проверьте условия использования и устройства."
    : !grant ? (accountBilling?.billingEnabled ? "Нет активного тарифа." : "Нет активного тарифа. Оплата пока недоступна.")
    : `${({ trial: "Пробный", start: "Старт", pro: "Про" } as Record<string, string>)[grant.key] ?? "Активный тариф"}${Number.isFinite(expiry) ? ` · до ${date.format(expiry)}` : ""}`);
  byId("account-access-status").textContent = pendingLegal ? `Новая версия условий: ${accountAccess?.policyVersion}. ${pricing}` : pricing;
  const limits = byId("account-limit-details");
  limits.hidden = !grant;
  const rows: HTMLElement[] = [];
  if (grant) for (const key of Object.keys(usageLabels) as Usage[]) {
    const left = grant.remaining?.[key];
    const maximum = grant.limits?.[key];
    if (!Number.isFinite(left) || !Number.isFinite(maximum)) continue;
    const term = document.createElement("dt");
    const value = document.createElement("dd");
    term.textContent = usageLabels[key];
    const format = (count: number) => key === "live_seconds"
      ? `${Math.floor(count / 60)} мин ${count % 60} с`
      : count.toLocaleString("ru");
    value.textContent = `${format(left)} из ${format(maximum)}`;
    rows.push(term, value);
  }
  byId("account-limits").replaceChildren(...rows);
}

async function refreshAccount(): Promise<void> {
  const request = ++accountRequests;
  const [access, billing] = await Promise.allSettled([
    call<AccountAccess>("account-access").then(validateAccess), call<Billing>("billing"),
  ]);
  if (request !== accountRequests || !authenticated) return;
  accountAccess = access.status === "fulfilled" ? access.value : undefined;
  accountBilling = billing.status === "fulfilled" && (billing.value?.mode === "commercial" || billing.value?.mode === "beta")
    ? billing.value : undefined;
  accountAvailability = !accountAccess ? "Не удалось проверить доступ. Повторите проверку."
    : accountAccess.mode === "commercial" && !accountBilling ? "Не удалось получить тариф и лимиты." : "";
  drawAccountState();
}

function openPreflight(intent: PreflightIntent, opener: HTMLButtonElement,
  submit: (value: Preflight) => Promise<void>): void {
  if (busy || !authenticated || !allowsAccount()) return;
  disposePreflight?.();
  const root = byId<HTMLTemplateElement>("preflight-template").content.cloneNode(true);
  surface.append(root);
  const dialog = byId<HTMLDialogElement>("preflight");
  const generation = privacy.generation;
  const startMeetingKey = meetingKey(active?.meeting);
  const pendingLifecycle = intent === "start" || intent === "resume" ? lifecycleOps.get(intent) : undefined;
  const permit = byId<HTMLInputElement>("preflight-permitted");
  const policy = byId<HTMLInputElement>("preflight-policy");
  const policyRow = byId("preflight-policy-row");
  const confirm = byId<HTMLButtonElement>("confirm-preflight");
  const retry = byId<HTMLButtonElement>("retry-preflight");
  const cancel = byId<HTMLButtonElement>("cancel-preflight");
  const feedback = byId("preflight-status");
  const mic = byId<HTMLSelectElement>("preflight-mic");
  const testMic = byId<HTMLButtonElement>("test-preflight-mic");
  const meter = byId<HTMLMeterElement>("preflight-mic-level");
  let access: AccountAccess | undefined;
  let goal: Goal | null = null;
  let ready = false;
  let measuring = false;
  let submitting = false;
  let revision = 0;
  const current = () => dialog.isConnected && dialog.open && generation === privacy.generation;
  const update = () => {
    confirm.disabled = !ready || submitting || measuring || (!policyRow.hidden && !policy.checked) ||
      (intent !== "policy" && !access?.consentRequired && !permit.checked);
    testMic.disabled = !mic.value || measuring || submitting;
    cancel.disabled = submitting;
  };
  const close = () => {
    if (disposePreflight === close) disposePreflight = undefined;
    if (measuring && current()) void call("audio-stop", { track: "microphone" }).catch(() => undefined);
    dialog.close();
    dialog.remove();
    if (opener.isConnected && !opener.hidden) opener.focus();
  };
  disposePreflight = close;
  byId("preflight-title").textContent = intent === "policy" ? "Условия использования"
    : intent === "resume" ? "Перед возобновлением встречи"
    : intent === "capture" ? "Перед включением захвата" : "Перед новой встречей";
  if (intent === "policy") dialog.querySelectorAll<HTMLElement>(".preflight-meeting-notice")
    .forEach(element => { element.hidden = true; });
  byId("preflight-privacy").onclick = () => void openCabinet("privacy");
  byId("preflight-practice").onclick = () => {
    if (submitting) return;
    close();
    void openCabinet("practice");
  };
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    if (!submitting) close();
  });
  cancel.onclick = close;
  permit.onchange = policy.onchange = mic.onchange = update;
  testMic.onclick = async () => {
    if (!mic.value || measuring || submitting) return;
    const sourceId = mic.value;
    measuring = true;
    meter.hidden = true;
    feedback.textContent = "Говорите в микрофон. Проверяем только локальный уровень…";
    update();
    try {
      const level = await call<{ peak: number }>("audio-level", { track: "microphone", sourceId });
      if (!current()) return;
      choices.microphone = sourceId;
      meter.value = level.peak;
      meter.hidden = false;
      feedback.textContent = level.peak > 0.01 ? "Сигнал микрофона получен." : "Сигнал очень тихий. Проверьте вход и уровень в системе.";
    } catch {
      if (current()) feedback.textContent = "Сигнал микрофона недоступен. Проверьте устройство и разрешения операционной системы.";
    } finally {
      measuring = false;
      if (current()) update();
    }
  };

  const inspect = async (): Promise<void> => {
    if (submitting || measuring) return;
    const check = ++revision;
    const sameCheck = () => current() && revision === check;
    access = undefined;
    goal = null;
    ready = false;
    policy.checked = permit.checked = false;
    policyRow.hidden = true;
    meter.hidden = true;
    retry.disabled = true;
    feedback.textContent = "";
    update();
    try {
      const inspected = await call<AccountAccess>("account-access").then(validateAccess);
      if (!sameCheck()) return;
      accountAccess = access = inspected;
      ++accountRequests;
      drawAccountState();
      if (inspected.consentRequired) {
        policyRow.hidden = false;
        byId("preflight-policy-label").textContent = `Я ознакомился с условиями и политикой и принимаю версию ${inspected.policyVersion}.`;
      }
      if (intent === "policy" || inspected.consentRequired) {
        ready = true;
        confirm.textContent = inspected.consentRequired ? "Принять условия" : "Закрыть";
        for (const element of dialog.querySelectorAll<HTMLElement>(".preflight-meeting-notice")) element.hidden = true;
        feedback.textContent = inspected.consentRequired ? "Откройте документы в кабинете перед принятием."
          : `Условия уже приняты${inspected.policyVersion ? ` (версия ${inspected.policyVersion})` : ""}.`;
        return;
      }
      confirm.textContent = intent === "capture" ? "Разрешить захват" : intent === "resume" ? "Возобновить встречу" : "Начать встречу";
      for (const element of dialog.querySelectorAll<HTMLElement>(".preflight-meeting-notice")) element.hidden = false;
      byId("preflight-backend").textContent = "Проверяем сервер встречи…";
      byId("preflight-models").textContent = "Читаем каталог…";
      byId("preflight-goal").hidden = byId("preflight-goal-label").hidden = true;
      mic.replaceChildren();
      mic.disabled = true;
      byId("preflight-mic-status").textContent = "Ищем доступные входы…";
      byId("preflight-system-status").textContent = "Ищем доступные выходы…";
      const [backend, catalog, devices, billing, nextGoal] = await Promise.allSettled([
        readActive(), call<ModelProfiles>("models"), call<Record<Track, Source[]>>("audio-sources"),
        inspected.mode === "commercial" ? call<Billing>("billing") : undefined,
        intent === "start" ? call<{ goal: Goal | null }>("account-goal")
          .catch(error => { if (failure(error).code !== "not_found") throw error; return { goal: null }; }) : undefined,
      ]);
      if (!sameCheck()) return;
      byId("preflight-backend").textContent = backend.status === "fulfilled" ? "Узел встречи и кабинет ответили"
        : "Нет подтверждённого соединения с узлом";
      const meetingChanged = backend.status === "fulfilled" && meetingKey(backend.value.meeting) !== startMeetingKey && !pendingLifecycle;
      const selected = catalog.status === "fulfilled" && Array.isArray(catalog.value?.models)
        ? (Object.keys(modelLabels) as ModelKind[]).map(kind => {
          const meeting = backend.status === "fulfilled" && intent !== "start" ? backend.value.meeting : undefined;
          const key = kind === "text" ? meeting?.textModel : kind === "speech" ? meeting?.speechModel : meeting?.visionModel;
          const effective = key ?? catalog.value.choices?.[kind] ?? catalog.value.defaults?.[kind];
          return { kind, model: catalog.value.models.find(model => model.key === effective && model.kind === kind && model.enabled !== false) };
        }) : [];
      byId("preflight-models").textContent = selected.length
        ? selected.map(({ kind, model }) => `${modelLabels[kind]}: ${model?.title ?? "нет доступной модели"}`).join(" · ")
        : "Каталог недоступен";
      const microphones = devices.status === "fulfilled" ? devices.value?.microphone ?? [] : [];
      const system = devices.status === "fulfilled" ? devices.value?.system ?? [] : [];
      mic.replaceChildren(new Option("Выберите вход", ""), ...microphones.map(source => new Option(source.label, source.id)));
      if (microphones.some(source => source.id === choices.microphone)) mic.value = choices.microphone;
      else if (microphones.length === 1) mic.value = microphones[0].id;
      mic.disabled = !microphones.length;
      byId("preflight-mic-status").textContent = microphones.length ? "Доступен для локальной проверки"
        : "Нет доступных входов. Можно продолжить без микрофона.";
      byId("preflight-system-status").textContent = system.length ? "Система сообщает о доступном выходе"
        : "Нет доступных выходов. Можно продолжить без системного звука.";
      if (nextGoal.status === "fulfilled") goal = nextGoal.value?.goal ?? null;
      if (goal || pendingLifecycle) {
        byId("preflight-goal").hidden = byId("preflight-goal-label").hidden = false;
        byId("preflight-goal").textContent = pendingLifecycle ? "Повтор ранее отправленной команды" : goal!.title;
      }
      if (billing.status === "fulfilled" && billing.value) accountBilling = billing.value;
      drawAccountState();
      const grant = accountBilling?.entitlements;
      const allowedText = selected.find(entry => entry.kind === "text")?.model;
      const issue = meetingChanged ? "Текущая встреча изменилась. Закройте проверку и обновите список."
        : backend.status === "rejected" ? "Проверьте соединение и повторите проверку."
        : !allowedText ? "Нет доступной текстовой модели. Проверьте настройки."
        : nextGoal.status === "rejected" ? "Не удалось загрузить выбранную цель. Повторите проверку."
        : inspected.mode === "commercial" && (billing.status === "rejected" || !billing.value) ? "Не удалось подтвердить тариф."
        : inspected.mode === "commercial" && !grant ? "Для встречи нужен активный тариф. В кабинете доступны планы и лимиты."
        : grant && !grant.modelKeys.includes(allowedText.key) ? "Выбранная текстовая модель недоступна на вашем тарифе."
        : "";
      ready = !issue;
      feedback.textContent = issue || "Модели проверены по каталогу; платный запрос для проверки не выполнялся.";
    } catch (error) {
      if (sameCheck()) feedback.textContent = failure(error).message;
    } finally {
      if (sameCheck()) {
        retry.disabled = false;
        update();
      }
    }
  };
  retry.onclick = () => void inspect();
  confirm.onclick = async () => {
    if (!access || !current() || confirm.disabled) return;
    submitting = true;
    update();
    if (access.consentRequired && access.policyVersion) {
      try {
        const result = validateAccess(await call<AccountAccess>("account-consent", { version: access.policyVersion }));
        if (!current()) return;
        accountAccess = result;
        ++accountRequests;
        drawAccountState();
        if (intent === "policy") {
          close();
          await run(refreshFocus);
        } else {
          // Legal consent and permission for a particular meeting are separate actions.
          submitting = false;
          await inspect();
        }
      } catch (error) {
        if (current()) feedback.textContent = failure(error).message;
      } finally {
        submitting = false;
        if (current()) update();
      }
      return;
    }
    const verification: Preflight = { permittedUse: true, version: access.policyVersion,
      ...(intent === "start" && goal ? { goalId: goal.id } : {}) };
    close();
    if (intent === "policy") await run(refreshFocus);
    else await run(() => submit(verification));
  };

  dialog.showModal();
  void inspect();
}

function showFocus(): void {
  const token = render("focus");
  focusTopbar.append(surface.querySelector(".focus-toolbar")!);
  select("focus");
  drawFocus();
  drawLiveMaterials();
  const input = byId<HTMLTextAreaElement>("question");
  bindPreviousTurns();
  bindAudio();
  bindToolbarTooltips();
  bindLiveActions();
  bindFocusSettings();
  bindFocusGuide(byId("focus-guide-offer"), byId("replay-guide"), () => {
    const shortcuts = focusShortcuts.map(shortcut => `${focusShortcutLabel(shortcut)} — ${shortcut.action} (в «Фокусе»)`);
    if (inputState?.modeShortcutRegistered) shortcuts.push(`${inputState.modeShortcut} — сменить размер окна`);
    if (inputState?.clickThroughShortcutRegistered) shortcuts.push(`${inputState.clickThroughShortcut} — переключить сквозные клики`);
    return shortcuts;
  }, () => {
    const start = byId("start-meeting");
    return start.hidden ? byId("open-settings") : start;
  });
  input.value = draft;
  lastQuestionEdit = -Infinity;
  composingQuestion = false;
  const markEdit = () => {
    lastQuestionEdit = performance.now();
    focusFit?.cancel();
    focusFit?.schedule();
  };
  input.oninput = () => { markEdit(); draft = input.value; draftRevision++; };
  input.addEventListener("compositionstart", () => { composingQuestion = true; focusFit?.cancel(); });
  input.addEventListener("compositionend", () => { composingQuestion = false; markEdit(); });
  input.onblur = () => { composingQuestion = false; focusFit?.schedule(); };
  input.onkeydown = (event) => {
    markEdit();
    if (event.ctrlKey && event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      input.form?.requestSubmit();
    }
  };
  startFocusFit();
  byId("refresh-context").onclick = () => void run(refreshFocus);
  byId("refresh-context-list").onclick = () => void run(loadContextChoices);
  byId("open-cabinet").onclick = () => void run(async () => {
    try { await core.invoke("open_cabinet", { section: "settings" }); }
    catch { feedback("Не удалось открыть кабинет. Проверьте адрес ядра и доступность браузера."); }
  });
  byId("open-cabinet-documents").onclick = () => void run(() => openCabinet("documents"));
  byId("open-cabinet-history").onclick = () => void run(() => openCabinet("history"));
  for (const section of ["practice", "privacy", "billing"] as const) {
    byId(`open-cabinet-${section}`).onclick = () => void openCabinet(section);
    byId(`access-${section}`).onclick = () => void openCabinet(section);
  }
  byId("access-refresh").onclick = () => {
    accountAccess = accountBilling = undefined;
    void run(refreshFocus);
  };
  byId("review-policy").onclick = event => openPreflight("policy", event.currentTarget as HTMLButtonElement, async () => refreshFocus());
  byId<HTMLSelectElement>("context-picker").onchange = event => {
    const id = (event.currentTarget as HTMLSelectElement).value;
    if (id) void run(() => activateContext(id));
  };
  byId("open-ended-history").onclick = () => {
    const meetingId = lastEndedMeetingId;
    if (meetingId) void showHistory(meetingId);
  };
  byId("sign-out").onclick = () => void run(async () => {
    const result = await call<{ serverRevoked?: boolean }>("sign-out");
    clearSession();
    showLogin();
    if (result?.serverRevoked === false) feedback("Локальный вход завершён. Сервер не подтвердил выход; завершите сеанс в кабинете.");
  }, true);
  byId("start-meeting").onclick = event => openPreflight("start", event.currentTarget as HTMLButtonElement, preflight => startMeeting(preflight));
  byId("resume-meeting").onclick = event => openPreflight("resume", event.currentTarget as HTMLButtonElement, async preflight => {
    const resumed = await submitLifecycle("resume", async () => {
      const previous = active?.meeting;
      const current = (await readActive()).meeting;
      if (!previous || !current?.canResume || meetingKey(current) !== meetingKey(previous)) {
        await refreshFocus();
        feedback("Нельзя продолжить: активная встреча изменилась.");
        return;
      }
      const { meetingId, epoch, contextRevision, commandLease } = current;
      return { meetingId, expectedEpoch: epoch, contextRevision, commandLease, opId: crypto.randomUUID(), ...preflight };
    });
    if (!resumed) return;
    resetAudio();
    resetWatch();
    forgetPreview();
    await refreshFocus();
  });
  byId("authorize-capture").onclick = event => openPreflight("capture", event.currentTarget as HTMLButtonElement, async preflight => {
    const scope = await commandScope();
    const meeting = await call<Meeting>("authorize-capture", { ...scope, ...preflight });
    if (token !== view || meetingKey(meeting) !== meetingKey(active?.meeting)) return;
    captureApprovedFor = meetingKey(meeting);
    drawFocus();
    feedback("Захват разрешён. Звуковые каналы по-прежнему выключены.");
  });
  const confirmReplace = byId("replace-confirm");
  byId("replace-meeting").onclick = () => {
    confirmReplace.hidden = false;
    confirmReplace.scrollIntoView({ block: "nearest" });
  };
  byId("cancel-replace").onclick = () => { confirmReplace.hidden = true; };
  byId("confirm-replace").onclick = event => {
    const expected = active?.meeting?.meetingId;
    if (expected) openPreflight("start", event.currentTarget as HTMLButtonElement, preflight => startMeeting(preflight, expected));
  };

  async function startMeeting(preflight: Preflight, replaceExpectedId?: string): Promise<void> {
    if (modelSavePending || contextBusy || !contextReady || !context) return;
    const started = await submitLifecycle("start", async () => {
      if (!active || !context) return;
      const revision = context.revision;
      const current = await readActive();
      if ((current.meeting?.meetingId || undefined) !== replaceExpectedId ||
          (replaceExpectedId && meetingKey(current.meeting) !== meetingKey(active.meeting))) {
        await refreshFocus();
        feedback("Активная встреча изменилась. Проверьте, какую встречу хотите начать.");
        return;
      }
      return { opId: crypto.randomUUID(), contextRevision: revision, commandLease: current.startCommandLease, replaceExpectedId, ...preflight };
    });
    if (!started) return;
    liveQuestion = liveAnswer = draft = "";
    clearLiveTelemetry();
    liveSections.clear();
    clearPreviousTurns();
    clearMaterials();
    resetAudio();
    resetWatch();
    forgetPreview();
    await refreshFocus();
  }
  byId<HTMLFormElement>("ask-form").onsubmit = (event) => {
    event.preventDefault();
    void run(async () => {
      const meeting = active?.meeting;
      const submitted = input.value;
      const revision = draftRevision;
      const text = submitted.trim();
      const attachment = preview;
      if (!meeting?.canContinue || (!text && !attachment)) return;
      let cleared = false;
      try {
        const scope = await commandScope();
        if (attachment && preview !== attachment) {
          feedback("Снимок больше недоступен. Выберите область снова.");
          return;
        }
        if (token === view && draftRevision === revision && input.value === submitted) {
          draft = input.value = "";
          cleared = true;
        }
        if (attachment) {
          forgetPreview();
          await sendSnapshot(scope, attachment.id, text || undefined);
        } else {
          await streamCommand("ask", { ...scope, opId: crypto.randomUUID(), text }, text);
        }
      } catch (error) {
        if (token === view && cleared && draftRevision === revision && !input.value && !liveAnswer && !liveSections.size) {
          draft = input.value = submitted;
        }
        throw error;
      }
    });
  };
  const confirmEnd = byId("end-confirm");
  byId("end-meeting").onclick = () => {
    const actions = document.getElementById("window-actions") as HTMLDetailsElement | null;
    if (actions) actions.open = false;
    if (draft) {
      confirmEnd.hidden = false;
      confirmEnd.scrollIntoView({ block: "nearest" });
    }
    else void run(endMeeting, true);
  };
  const clickThroughBtn = document.getElementById("click-through") as HTMLButtonElement | null;
  if (clickThroughBtn) clickThroughBtn.onclick = () => void toggleClickThrough();
  if (inputState) drawInputState(inputState);
  byId("confirm-end").onclick = () => void run(endMeeting, true);
  byId("cancel-end").onclick = () => { confirmEnd.hidden = true; };

  async function endMeeting(): Promise<void> {
    const meeting = active?.meeting;
    if (!meeting) return;
    const meetingId = String(lifecycleOps.get("end")?.meetingId ?? meeting.meetingId);
    const ended = await submitLifecycle("end", async () => {
      const current = (await readActive()).meeting;
      if (!current || meetingKey(current) !== meetingKey(meeting)) {
        await refreshFocus();
        feedback("Состояние встречи изменилось. Проверьте данные перед завершением.");
        return;
      }
      return { meetingId, expectedEpoch: meeting.epoch, commandLease: current.commandLease, opId: crypto.randomUUID() };
    });
    if (!ended) return;
    lastEndedMeetingId = meetingId;
    active = undefined;
    draft = liveAnswer = liveQuestion = "";
    clearLiveTelemetry();
    liveSections.clear();
    clearPreviousTurns();
    clearMaterials();
    resetAudio();
    resetWatch();
    forgetPreview();
    await showHistory(meetingId);
  }

}

async function openCabinet(section: "history" | "documents" | "settings" | "practice" | "privacy" | "billing" | "register"): Promise<void> {
  try { await core.invoke("open_cabinet", { section }); }
  catch { feedback("Не удалось открыть раздел кабинета. Проверьте адрес ядра и доступность браузера."); }
}

function bindToolbarTooltips(): void {
  const toolbar = document.querySelector<HTMLElement>(".focus-toolbar")!;
  const buttons = [byId<HTMLButtonElement>("mic-controls"), byId<HTMLButtonElement>("system-controls"), byId<HTMLButtonElement>("auto")];
  let hovered: HTMLButtonElement | undefined;
  let focused: HTMLButtonElement | undefined;
  let dismissed: HTMLButtonElement | undefined;
  let visible: HTMLButtonElement | undefined;
  function update(): void {
    const candidate = hovered ?? focused;
    visible = candidate && candidate !== dismissed && !candidate.closest("[hidden]") ? candidate : undefined;
    for (const button of buttons) byId(button.getAttribute("aria-describedby")!).hidden = button !== visible;
  }
  for (const button of buttons) {
    const tooltip = byId(button.getAttribute("aria-describedby")!);
    button.addEventListener("mouseenter", () => { hovered = button; dismissed = undefined; update(); });
    button.addEventListener("mouseleave", (event) => {
      if (event.relatedTarget instanceof Node && tooltip.contains(event.relatedTarget)) return;
      if (hovered === button) hovered = undefined;
      update();
    });
    button.addEventListener("focus", () => { hovered = undefined; focused = button; dismissed = undefined; update(); });
    button.addEventListener("blur", () => { focused = undefined; update(); });
    tooltip.addEventListener("mouseleave", (event) => {
      if (event.relatedTarget instanceof Node && button.contains(event.relatedTarget)) return;
      if (hovered === button) hovered = undefined;
      update();
    });
  }
  toolbar.addEventListener("keydown", (event) => {
    const key = event as KeyboardEvent;
    if (key.key !== "Escape" || key.defaultPrevented || key.isComposing || !visible) return;
    if (key.target instanceof Element && key.target.closest("dialog")) return;
    dismissed = visible;
    key.preventDefault();
    update();
  });
  toolbar.addEventListener("click", () => {
    hovered = undefined;
    dismissed = focused;
    update();
  });
}

function bindFocusSettings(): void {
  const dialog = byId<HTMLDialogElement>("focus-settings");
  activeCameraUi?.detach();
  activeCameraUi = cameraController.attachUi(copySelected);
  function openSettings(section?: HTMLElement): void {
    feedback("");
    byId("settings-feedback").textContent = "";
    dialog.hidden = false;
    dialog.showModal();
    startModelRefresh();
    dialog.scrollTop = 0;
    if (section) {
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: "start" });
    }
    void loadModelProfiles();
    void activeCameraUi?.refreshStatus();
  }
  byId("open-settings").onclick = () => openSettings();
  byId("open-meeting-models").onclick = () => openSettings(byId("models-heading"));
  dialog.addEventListener("close", stopModelRefresh);
  dialog.addEventListener("close", () => {
    dialog.hidden = true;
    refreshCompositor();
  });
  byId<HTMLButtonElement>("refresh-model-latency").onclick = () => void refreshModelLatency(true);
  for (const kind of ["speech", "text", "vision"] as const) {
    byId<HTMLSelectElement>(`${kind}-model`).onchange = () => drawModelSave(kind);
    byId(`save-${kind}-model`).onclick = () => void saveModelProfile(kind);
  }
  for (const kind of ["text", "vision"] as const) {
    byId(`reset-${kind}-model`).onclick = () => void saveModelProfile(kind, true);
  }
  drawModelProfiles();
  const layout = byId<HTMLSelectElement>("focus-layout");
  layout.onchange = () => void changeWindowMode(layout.value === "expanded");
  function applyAppearance(value: unknown): void {
    Object.assign(focusPreferences, normalizeAppearance(value));
    saveFocusPreferences();
    drawFocusPreferences();
  }
  const theme = byId<HTMLSelectElement>("appearance-theme");
  theme.onchange = () => applyAppearance({ ...focusPreferences, theme: theme.value });
  const font = byId<HTMLSelectElement>("focus-font");
  font.onchange = () => applyAppearance({ ...focusPreferences, font: font.value });
  byId("reset-appearance").onclick = () => applyAppearance(DEFAULT_APPEARANCE);
  for (const [id, key] of [["focus-background", "background"], ["focus-text-visibility", "textVisibility"]] as const) {
    const input = byId<HTMLInputElement>(id);
    input.oninput = () => {
      focusPreferences[key] = normalizeVisibility(input.valueAsNumber, DEFAULT_APPEARANCE[key]);
      saveFocusPreferences();
      drawFocusPreferences();
    };
  }
  const recent = byId<HTMLInputElement>("focus-recent");
  recent.onchange = () => {
    focusPreferences.recent = recent.checked;
    saveFocusPreferences();
    drawRecentUtterance();
  };
  const attach = byId<HTMLInputElement>("attach-screenshot");
  attach.onchange = () => {
    focusPreferences.attachScreenshot = attach.checked;
    saveFocusPreferences();
  };
  for (const shortcut of focusShortcuts) {
    const select = byId<HTMLSelectElement>(shortcut.setting);
    const update = () => {
      select.value = focusPreferences.shortcuts[shortcut.setting];
      byId(shortcut.label).textContent = focusShortcutLabel(shortcut);
      byId(shortcut.button).setAttribute("aria-keyshortcuts", focusShortcutLabel(shortcut, "Control"));
    };
    select.onchange = () => {
      if (select.value !== "Alt" && select.value !== "Shift") return;
      focusPreferences.shortcuts[shortcut.setting] = select.value;
      saveFocusPreferences();
      update();
    };
    update();
  }
  drawFocusPreferences();
}

function drawModelSave(kind: ModelKind): void {
  const select = byId<HTMLSelectElement>(`${kind}-model`);
  if (!select) return;
  const effective = modelProfiles?.choices[kind] ?? modelProfiles?.defaults[kind];
  const selected = modelProfiles?.models.find(model => model.kind === kind && model.key === select.value);
  const fallbacks = (selected?.fallbacks ?? []).map(key => modelProfiles?.models.find(model => model.key === key)?.title).filter(Boolean);
  const details = byId(`${kind}-model-status`);
  const reconciliation = modelProfiles?.reconciliationNotices?.find(item => item.kind === kind);
  const modelName = (key: string) => modelProfiles?.models.find((model) => model.key === key)?.title ?? key;
  const choiceStatus = reconciliation
    ? `Прежний выбор (${modelName(reconciliation.previousKey)}) стал недоступен — для следующей встречи выбран профиль по умолчанию. `
    : modelProfiles?.unavailable?.includes(kind) ? "Прежний выбор недоступен. " : "";
  const current = active?.meeting?.[`${kind}Model`] || undefined;
  const pinned = current ? ` Сейчас: ${modelName(current)}.` : "";
  const pending = current && effective && current !== effective ? ` Со следующей встречи: ${modelName(effective)}.` : "";
  details.textContent = modelProfiles ? choiceStatus + (modelProfiles.choices[kind] ? "Настроено в аккаунте." :
    modelProfiles.defaults[kind] ? "По умолчанию." : "Модель по умолчанию недоступна.")
    + (selected ? ` Провайдер: ${selected.provider}.` : "")
    + (kind === "speech" && selected?.features?.includes("fixed-delay-80ms") ? " Конфигурация модели: 80 мс (фиксированная, не измеренная задержка)." : "")
    + (fallbacks.length ? ` Резерв в каталоге: ${fallbacks.join(", ")}.` : "") + pinned + pending : pinned;
  details.hidden = !details.textContent;
  byId<HTMLButtonElement>(`save-${kind}-model`).disabled = modelsBusy || !selected || selected.enabled === false || select.value === effective;
  if (kind !== "speech") {
    const reset = byId<HTMLButtonElement>(`reset-${kind}-model`);
    reset.hidden = !(modelProfiles?.choices[kind] || modelProfiles?.unavailable?.includes(kind));
    reset.disabled = modelsBusy || modelSavePending || !modelProfiles?.defaults[kind];
  }
  if (kind === "vision") byId("vision-model-note").hidden = selected?.provider !== "fake";
  if (kind !== "speech") {
    const estimate = byId(`${kind}-model-latency`);
    estimate.hidden = false;
    estimate.textContent = selected ? describeModelLatency(selected.key) : "Нет замеров";
  }
}

function formatMetric(metric: LatencyMetric | null | undefined, label: string): string {
  if (!metric) return `${label}: Нет замеров`;
  if (metric.status === "unavailable" || metric.status === "Недоступна") return `${label}: Недоступна`;
  if (metric.status === "unchecked" || metric.status === "Не проверено") return `${label}: Не проверено`;
  if (metric.stale || metric.status === "stale" || metric.status === "Устарело") return `${label}: Устарело`;
  const p50 = metric.p50Ms;
  const p95 = metric.p95Ms;
  const last = metric.lastMs;
  const valid = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0;
  if (!valid(p50) && !valid(last)) return `${label}: Нет замеров`;
  const summary = valid(p50) ? `p50 ${Math.round(p50!)} мс${valid(p95) ? ` / p95 ${Math.round(p95!)} мс` : ""}` : `последнее ${Math.round(last!)} мс`;
  const exploratory = metric.sampleCount < 30 ? " · p95 предварительный" : "";
  const source = metric.source === "live-traffic" ? "живой трафик" : metric.source === "live-benchmark" ? "бенчмарк" :
    metric.source === "transport-probe" ? "API RTT" : "offline fixture";
  const measuredAt = metric.measuredAt ? ` · ${new Date(metric.measuredAt).toLocaleString("ru-RU")}` : "";
  return `${label}: ${summary} · ${metric.sampleCount} зам. · ${source} · ${metric.boundary}; ${metric.mode}${exploratory}${measuredAt}`;
}

function describeModelLatency(key: string): string {
  const metrics = modelProfiles?.latency?.models?.[key];
  return `${formatMetric(metrics?.apiRtt, "Провайдер API RTT")} · ${formatMetric(metrics?.ttft, "Первый токен TTFT")}`;
}

function drawSpeechMeasurements(): void {
  const panel = byId("speech-model-latency");
  if (!panel) return;
  const speech = modelProfiles?.latency?.speech;
  const key = modelProfiles?.choices.speech ?? modelProfiles?.defaults.speech;
  const activeModel = modelProfiles?.models.find(model => model.key === key && model.kind === "speech");
  const fixed = activeModel?.features?.includes("fixed-delay-80ms");
  const connections = Object.entries(speechConnections).map(([lane, item]) => {
    const laneLabel = lane === "me" || lane === "microphone" ? "Микрофон" : "Системный звук";
    const gap = item.lostAudioBytes ? ` (потеряно ${item.lostAudioBytes} байт)` : "";
    const rtt = item.apiRttMs !== undefined && Number.isFinite(item.apiRttMs) && item.apiRttMs >= 0
      ? ` · WS RTT ${Math.round(item.apiRttMs)} мс` : "";
    return `${laneLabel}: ${item.status}${gap}${rtt}`;
  }).join(" / ");
  const connection = connections || speech?.connection || "Не проверено";
  panel.textContent = `${activeModel?.title ?? "Профиль речи не выбран"}${fixed ? " · фиксированная задержка модели 80 мс (конфигурация, не замер)" : ""}. ` +
    `Соединение: ${connection}. ${formatMetric(speech?.firstWord, "Первое слово")} · ${formatMetric(speech?.silenceToFinal, "Сигнал тишины → финал")}`;
}

function startModelRefresh(): void {
  stopModelRefresh();
  modelRefreshBackoff = 15_000;
  const tick = () => {
    if (!byId<HTMLDialogElement>("focus-settings").open || !authenticated) return;
    void refreshModelLatency(false).finally(() => {
      if (!byId<HTMLDialogElement>("focus-settings").open || !authenticated) return;
      modelRefreshTimer = window.setTimeout(tick, modelRefreshBackoff);
    });
  };
  modelRefreshTimer = window.setTimeout(tick, 15_000);
}

function stopModelRefresh(): void {
  if (modelRefreshTimer !== undefined) window.clearTimeout(modelRefreshTimer);
  modelRefreshTimer = undefined;
  modelRefreshSerial++;
  modelRefreshPending = false;
}

async function refreshModelLatency(manual: boolean): Promise<void> {
  if (modelRefreshPending || modelsBusy || modelSavePending || !authenticated || !allowsAccount()) return;
  const serial = ++modelRefreshSerial;
  const epoch = sessionEpoch;
  const oldValues = Object.fromEntries((['speech', 'text', 'vision'] as const).map(kind =>
    [kind, byId<HTMLSelectElement>(`${kind}-model`).value]));
  modelRefreshPending = true;
  if (manual) modelsNotice = "Обновляем кэшированные задержки…";
  drawModelProfiles();
  try {
    const result = await call<ModelProfiles>("models");
    if (serial !== modelRefreshSerial || epoch !== sessionEpoch || !authenticated || !byId<HTMLDialogElement>("focus-settings").open) return;
    modelProfiles = result;
    modelRefreshBackoff = 15_000;
    modelsNotice = result.latency?.updatedAt ? `Замеры обновлены: ${new Date(result.latency.updatedAt).toLocaleTimeString("ru-RU")}.` : "Кэшированные данные обновлены; новых замеров пока нет.";
    drawModelProfiles();
    // A refresh is observational and must not replace an unsaved model choice.
    for (const kind of ["speech", "text", "vision"] as const) {
      const select = byId<HTMLSelectElement>(`${kind}-model`);
      if (oldValues[kind] && [...select.options].some(option => option.value === oldValues[kind])) select.value = oldValues[kind]!;
      drawModelSave(kind);
    }
  } catch (error) {
    if (serial !== modelRefreshSerial || epoch !== sessionEpoch) return;
    modelRefreshBackoff = Math.min(120_000, Math.max(15_000, modelRefreshBackoff * 2));
    modelsNotice = manual ? failure(error).message : "Не удалось обновить задержки; повторим позже.";
    if (manual) onError(error);
    byId("models-feedback").textContent = modelsNotice;
  } finally {
    if (serial === modelRefreshSerial) {
      modelRefreshPending = false;
      byId<HTMLButtonElement>("refresh-model-latency").disabled = modelsBusy || modelSavePending;
    }
  }
}

function drawModelProfiles(): void {
  if (!document.getElementById("text-model")) return;
  for (const kind of ["speech", "text", "vision"] as const) {
    const select = byId<HTMLSelectElement>(`${kind}-model`);
    const available = modelProfiles?.models.filter(model => model.kind === kind).sort((a, b) => {
      const left = modelProfiles?.latency?.models?.[a.key]?.ttft?.p50Ms;
      const right = modelProfiles?.latency?.models?.[b.key]?.ttft?.p50Ms;
      const leftMetric = modelProfiles?.latency?.models?.[a.key]?.ttft;
      const rightMetric = modelProfiles?.latency?.models?.[b.key]?.ttft;
      const leftFresh = left !== null && left !== undefined && !leftMetric?.stale && leftMetric?.status !== "stale";
      const rightFresh = right !== null && right !== undefined && !rightMetric?.stale && rightMetric?.status !== "stale";
      if (leftFresh !== rightFresh) return leftFresh ? -1 : 1;
      return leftFresh && rightFresh ? left! - right! : a.title.localeCompare(b.title, "ru");
    }) ?? [];
    const effective = modelProfiles?.choices[kind] ?? modelProfiles?.defaults[kind];
    select.replaceChildren();
    for (const model of available) {
      const option = document.createElement("option");
      option.value = model.key;
      option.disabled = model.enabled === false;
      const metrics = modelProfiles?.latency?.models?.[model.key];
      const badge = (metric: LatencyMetric | null | undefined, label: string) =>
        metric && !metric.stale && metric.p50Ms !== null && metric.status !== "unavailable"
          ? ` · ${label} ${Math.round(metric.p50Ms)} мс` : "";
      option.textContent = (model.provider === "codex-local" ? "Codex · модель по умолчанию" : model.title) +
        (model.enabled === false ? " · Недоступна (отключена сервером)" : "") +
        badge(metrics?.ttft, "TTFT p50") + badge(metrics?.apiRtt, "API RTT p50") +
        (model.reasoning === "off" ? "" : ` · рассуждение: ${model.reasoning}`);
      select.append(option);
    }
    if (!effective || !available.some(model => model.key === effective)) {
      const unavailable = document.createElement("option");
      unavailable.value = effective ?? "";
      unavailable.textContent = effective ? "Сохранённый профиль недоступен" : "Профиль не выбран";
      unavailable.disabled = true;
      select.prepend(unavailable);
    }
    select.value = effective ?? "";
    const enabledProfiles = available.filter(model => model.enabled !== false);
    const lockedSpeech = kind === "speech" && enabledProfiles.length === 1 && enabledProfiles[0]?.features?.includes("fixed-delay-80ms");
    select.disabled = modelsBusy || !available.length || Boolean(lockedSpeech);
    byId<HTMLButtonElement>(`save-${kind}-model`).hidden = Boolean(lockedSpeech);
    drawModelSave(kind);
  }
  byId("models-feedback").textContent = modelsNotice;
  const reconcile = document.getElementById("models-reconciliation-notice");
  if (reconcile) {
    const notices = modelProfiles?.reconciliationNotices ?? [];
    if (notices.length) {
      const kindLabels: Record<ModelKind, string> = { speech: "Речь", text: "Текст", vision: "Снимок" };
      reconcile.textContent = notices.map((item) => {
        const fallbackTitle = modelProfiles?.models.find(model => model.key === item.fallbackKey)?.title ?? item.fallbackKey ?? "не задана";
        return `${kindLabels[item.kind]}: прежний профиль (${item.previousKey}) недоступен, для следующей встречи применяется «${fallbackTitle}».`;
      }).join(" ");
      reconcile.hidden = false;
    } else {
      reconcile.textContent = "";
      reconcile.hidden = true;
    }
  }
  const refresh = byId<HTMLButtonElement>("refresh-model-latency");
  if (refresh) refresh.disabled = modelRefreshPending || modelsBusy || modelSavePending;
  drawSpeechMeasurements();
  drawLiveLatencySummary();
}

async function loadModelProfiles(): Promise<void> {
  if (modelsBusy || !authenticated || !allowsAccount()) return;
  const epoch = sessionEpoch;
  const generation = privacy.generation;
  const request = ++modelsRequest;
  const isCurrent = () => authenticated && epoch === sessionEpoch && generation === privacy.generation && request === modelsRequest;
  modelsBusy = true;
  modelsNotice = "Загружаем профили…";
  drawModelProfiles();
  try {
    const result = await call<ModelProfiles>("models");
    if (!isCurrent()) return;
    modelProfiles = result;
    modelsNotice = "Выбор сохраняется в аккаунте только кнопкой «Сохранить».";
  } catch (error) {
    if (!isCurrent()) return;
    modelsNotice = failure(error).message;
    onError(error);
  } finally {
    if (isCurrent()) { modelsBusy = false; drawModelProfiles(); }
  }
}

async function saveModelProfile(kind: ModelKind, reset = false): Promise<void> {
  if (modelsBusy || busy || contextBusy || !authenticated || !allowsAccount()) return;
  if (lifecycleOps.has("start")) {
    modelsNotice = "Сначала уточните результат начала встречи повтором команды.";
    drawModelProfiles();
    return;
  }
  const key = reset ? null : byId<HTMLSelectElement>(`${kind}-model`).value;
  if (key !== null && !modelProfiles?.models.some(model => model.kind === kind && model.key === key && model.enabled !== false)) return;
  const epoch = sessionEpoch;
  const generation = privacy.generation;
  const request = ++modelsRequest;
  const isCurrent = () => authenticated && epoch === sessionEpoch && generation === privacy.generation && request === modelsRequest;
  modelsBusy = true;
  modelSavePending = true;
  modelsNotice = "Сохраняем выбор…";
  // A timed-out PUT may still have committed: no Start may reuse the old account revision.
  contextEpoch++;
  context = undefined;
  drawModelProfiles();
  if (selectedTab === "focus") drawFocus();
  let saved = false;
  try {
    const result = await call<ModelProfiles>("models-set", { kind, key });
    if (!isCurrent()) return;
    modelProfiles = result;
    if (result.choices[kind] !== key) {
      throw { code: "conflict", message: "Выбор модели изменился. Загрузите настройки заново." };
    }
    saved = true;
    contextEpoch++;
    const refreshed = await call<ContextPicker>("contexts");
    if (!isCurrent()) return;
    context = refreshed.context;
    contextChoices = refreshed.contexts;
    contextReady = true;
    modelsNotice = key === null ? "Восстановлен профиль по умолчанию."
      : active?.meeting ? "Выбор сохранён для следующей встречи." : "Выбор сохранён в аккаунте.";
  } catch (error) {
    if (!isCurrent()) return;
    modelsNotice = saved
      ? "Выбор сохранён в аккаунте, но контекст не обновлён. Нажмите «Обновить контекст с сайта» перед новой встречей."
      : "Сервер не подтвердил сохранение. Загрузите настройки заново и обновите контекст перед новой встречей.";
    onError(error);
  } finally {
    if (isCurrent()) {
      contextEpoch++;
      modelsBusy = false;
      modelSavePending = false;
      drawModelProfiles();
      if (selectedTab === "focus") drawFocus();
    }
  }
}

function focusShortcutLabel(shortcut: FocusShortcut, control = "Ctrl"): string {
  return `${control}+${focusPreferences.shortcuts[shortcut.setting]}+${shortcut.digit}`;
}

async function refreshFocus(expectedView?: number): Promise<void> {
  if (contextBusy || modelSavePending) return;
  const generation = privacy.generation;
  const accountEpoch = contextEpoch;
  const request = ++contextsRequest;
  const epoch = sessionEpoch;
  const sameSession = () => authenticated && epoch === sessionEpoch && generation === privacy.generation;
  const isCurrent = () => sameSession() && (expectedView === undefined || expectedView === view);
  contextBusy = true;
  contextReady = false;
  contextNotice = "";
  if (selectedTab === "focus") drawFocus();
  try {
    if (!accountAccess) await refreshAccount();
    if (!isCurrent() || request !== contextsRequest || accountAccess?.consentRequired) return;
    const current = await readActive();
    if (!isCurrent() || request !== contextsRequest) return;
    applyActive(current);
    if (selectedTab === "focus" && authenticated) drawFocus();
    if (current.meeting?.canContinue) await ensureWatch(current.meeting);
    const result = await call<ContextPicker>("contexts");
    if (!isCurrent() || request !== contextsRequest || accountEpoch !== contextEpoch || modelSavePending) return;
    context = result.context;
    contextChoices = result.contexts;
    contextReady = true;
  } catch (error) {
    if (!isCurrent() || request !== contextsRequest) return;
    contextNotice = "Не удалось обновить контекст. Повторите обновление перед началом встречи.";
    onError(error);
  } finally {
    if (sameSession() && request === contextsRequest) {
      contextBusy = false;
      if (selectedTab === "focus") drawFocus();
    }
  }
}

async function loadContextChoices(): Promise<void> {
  if (contextBusy || modelSavePending) return;
  const request = ++contextsRequest;
  const epoch = sessionEpoch;
  const accountEpoch = contextEpoch;
  contextBusy = true;
  contextReady = false;
  contextNotice = "";
  if (selectedTab === "focus") drawFocus();
  try {
    const result = await call<ContextPicker>("contexts");
    if (request !== contextsRequest || epoch !== sessionEpoch || accountEpoch !== contextEpoch || !authenticated) return;
    contextChoices = result.contexts;
    context = result.context;
    contextReady = true;
  } catch (error) {
    if (request === contextsRequest && epoch === sessionEpoch) {
      contextNotice = "Не удалось обновить контекст. Повторите попытку перед началом встречи.";
      onError(error);
    }
  } finally {
    if (request === contextsRequest && epoch === sessionEpoch) {
      contextBusy = false;
      if (selectedTab === "focus") drawFocus();
    }
  }
}

async function activateContext(id: string): Promise<void> {
  if (active?.meeting || contextBusy || modelSavePending || !contextChoices.some(choice => choice.id === id)) return;
  const request = ++contextsRequest;
  const epoch = sessionEpoch;
  contextEpoch++;
  contextBusy = true;
  contextReady = false;
  contextNotice = "";
  drawFocus();
  try {
    const result = await call<ContextPicker>("context-activate", { id });
    if (request !== contextsRequest || epoch !== sessionEpoch || !authenticated || active?.meeting) return;
    context = result.context;
    contextChoices = result.contexts;
    contextReady = true;
    contextNotice = "";
    feedback(contextChoices.some(choice => choice.id === id && choice.active)
      ? "Контекст выбран для следующей встречи." : "Активный контекст изменился на другом устройстве. Проверьте выбор.");
  } catch (error) {
    if (request === contextsRequest && epoch === sessionEpoch) {
      context = undefined;
      contextReady = false;
      contextNotice = "Сервер не подтвердил переключение. Обновите контекст перед началом встречи.";
      onError(error);
    }
  } finally {
    if (request === contextsRequest && epoch === sessionEpoch) {
      contextBusy = false;
      if (selectedTab === "focus") drawFocus();
    }
  }
}

function canCapture(): boolean {
  return Boolean(active?.meeting?.canContinue && captureApprovedFor === meetingKey(active.meeting));
}

function meetingKey(meeting?: Meeting | null): string {
  return meeting ? `${meeting.meetingId}:${meeting.epoch}` : "";
}

function applyActive(current: Active): void {
  const previous = active?.meeting;
  active = current;
  if (captureApprovedFor && (captureApprovedFor !== meetingKey(current.meeting) || !current.meeting?.canContinue)) captureApprovedFor = "";
  if (meetingKey(previous) === meetingKey(current.meeting) && previous?.canContinue === current.meeting?.canContinue) return;
  const interrupted = manualAnswer || Boolean(watchTurn && liveQuestion);
  turnEpoch++;
  resetWatch();
  resetAudio();
  forgetPreview();
  if (previous?.meetingId !== current.meeting?.meetingId) {
    liveQuestion = liveAnswer = "";
    clearLiveTelemetry(true);
    liveSections.clear();
    clearPreviousTurns();
    clearMaterials();
  } else {
    speechConnections = {};
    lastSpeechRecognition = undefined;
    questionEndToAnswerMs = undefined;
    activeTurnOriginPerfMs = undefined;
    activeTurnFirstVisibleRecorded = false;
  }
  drawLiveMaterials();
  if (interrupted && previous?.meetingId === current.meeting?.meetingId) {
    streamStatus = "Предыдущая сессия прервана. Итог ответа проверьте в истории.";
  }
}

function resetWatch(): void {
  watchEpoch++;
  window.clearTimeout(watchTimer);
  watchTimer = undefined;
  watchIdentity = watchKey = watchTurn = streamStatus = "";
  watchSeq = 0;
  watchRetries = 0;
  watchReady = autoEnabled = manualAnswer = false;
  lastQuestion = undefined;
  announceLiveStatus("");
}

function forgetPreview(): void {
  window.clearTimeout(previewExpiry);
  preview = undefined;
}

function drawLiveActions(): void {
  const auto = byId<HTMLButtonElement>("auto");
  auto.disabled = !watchReady;
  const snapshotButton = byId<HTMLButtonElement>("snapshot");
  snapshotButton.disabled = privacy.status !== "verified" || !canCapture();
  snapshotButton.title = privacy.status !== "verified" ? "Снимки недоступны в видимом окне"
    : !canCapture() ? "Сначала подтвердите разрешённое использование" : "Сделать снимок области";
  auto.setAttribute("aria-pressed", String(autoEnabled));
  byId<HTMLButtonElement>("ask-last").disabled = !lastQuestion || !watchReady;
  setStatus("stream-status", streamStatus);
  byId("snapshot-preview").hidden = !preview;
  byId<HTMLTextAreaElement>("question").required = !preview;
  const image = byId<HTMLImageElement>("preview-image");
  if (preview?.dataUrl) image.src = preview.dataUrl;
  else image.removeAttribute("src");
}

async function commandScope(): Promise<{ meetingId: string; expectedEpoch: number; commandLease: string }> {
  const previous = active?.meeting;
  const current = await readActive();
  applyActive(current);
  const meeting = current.meeting;
  if (!previous || !meeting?.canContinue || meeting.meetingId !== previous.meetingId || meeting.epoch !== previous.epoch) {
    if (selectedTab === "focus") drawFocus();
    throw { code: "conflict", message: "Состояние встречи изменилось. Обновите данные." };
  }
  return { meetingId: meeting.meetingId, expectedEpoch: meeting.epoch, commandLease: meeting.commandLease };
}

async function ensureWatch(meeting: Meeting): Promise<void> {
  const key = meetingKey(meeting);
  if (watchKey === key) return;
  window.clearTimeout(watchTimer);
  watchTimer = undefined;
  if (watchKey) await call("watch-stop");
  if (watchIdentity !== key && watchIdentity) resetWatch();
  watchIdentity = watchKey = key;
  const epoch = ++watchEpoch;
  try {
    await call("watch-start", { meetingId: meeting.meetingId, expectedEpoch: meeting.epoch,
      commandLease: meeting.commandLease, afterSeq: watchSeq }, (value) => {
      if (epoch !== watchEpoch) return;
      if (value.kind === "watch-error" || value.kind === "watch-stopped") {
        if (value.code === "unauthorized") {
          void call("sign-out").catch(() => undefined).finally(() => { if (epoch === watchEpoch) onError(value); });
          return;
        }
        watchReady = autoEnabled = false;
        watchKey = "";
        if (watchTimer === undefined) scheduleWatchRetry(epoch, key);
      } else if (value.epoch === meeting.epoch && typeof value.seq === "number" && value.seq > watchSeq) {
        if (value.seq !== watchSeq + 1 && value.kind !== "gap") {
          watchKey = "";
          watchReady = autoEnabled = false;
          void call("watch-stop").catch(() => undefined).finally(() => {
            if (epoch === watchEpoch && watchTimer === undefined) scheduleWatchRetry(epoch, key);
          });
          return;
        }
        watchSeq = value.seq;
        if (value.kind === "gap") {
          const lostTurn = manualAnswer ? "" : liveTurn;
          if (watchTurn) announceLiveStatus("");
          watchTurn = "";
          lastQuestion = undefined;
          streamStatus = "Часть событий недоступна. Подтверждённые записи — во вкладке «История».";
          void reconcileGap(epoch, meeting, lostTurn);
        } else if (value.kind === "autoChanged") {
          watchReady = true;
          watchRetries = 0;
          autoEnabled = Boolean(value.enabled);
          if (streamStatus === "Связь с событиями встречи прервана.") streamStatus = "";
        } else if (value.kind === "speechStatus" && value.lane) {
          const rawStatus = value.speechStatus ?? "";
          const label: Record<string, string> = {
            connecting: "Подключение",
            connected: "Готово",
            ready: "Готово",
            reconnecting: "Переподключение",
            unavailable: "Недоступно",
          };
          speechConnections[value.lane] = {
            rawStatus,
            status: label[rawStatus] ?? "Неизвестно",
            apiRttMs: value.apiRttMs,
            lostAudioBytes: typeof value.lostAudioBytes === "number" && value.lostAudioBytes > 0 ? value.lostAudioBytes : undefined,
          };
          drawMeetingModelStatus();
        } else if (value.kind === "speechRecognition" && value.lane && value.recognitionMetric &&
          typeof value.recognitionMs === "number" && Number.isFinite(value.recognitionMs) && value.recognitionMs >= 0) {
          lastSpeechRecognition = { lane: value.lane, metric: value.recognitionMetric, ms: value.recognitionMs };
          drawMeetingModelStatus();
        } else if (value.kind === "answerRoute" && value.model) {
          currentAnswerModel = value.model;
          currentFallbackIndex = value.fallbackIndex;
          currentAnswerTTFT = value.ttftMs;
          currentFallbackReason = value.fallbackReason;
          drawMeetingModelStatus();
        } else if ((value.kind === "utterance" || value.kind === "questionState") && value.questionId && value.questionText) {
          lastQuestion = { id: value.questionId, text: value.questionText };
          if (questionPerfById.size >= 32) {
            const oldest = questionPerfById.keys().next().value;
            if (oldest !== undefined) questionPerfById.delete(oldest);
          }
          questionPerfById.set(value.questionId, performance.now());
        } else if (value.kind === "turnStarted" && value.turnId) {
          const seen = observedTurns.has(value.turnId);
          observedTurns.add(value.turnId);
          if (value.requestKind === "auto" && !manualAnswer && !seen) {
            const originPerfMs = value.sourceQuestionId ? questionPerfById.get(value.sourceQuestionId) : undefined;
            beginLiveTurn(value.questionText || (lastQuestion?.id === value.sourceQuestionId ? lastQuestion?.text : undefined) || "Автоответ", value.turnId, originPerfMs);
            watchTurn = value.turnId;
            drawLiveMaterials();
          } else if (value.requestKind === "auto" && !manualAnswer && value.turnId === liveTurn && liveOutcome === undefined) {
            watchTurn = value.turnId;
          }
        } else if (value.kind === "turnMaterials" && value.turnId) {
          if (turnMaterials.size >= 64 && !turnMaterials.has(value.turnId)) {
            const oldest = [...turnMaterials.keys()].find(id => id !== liveTurn);
            if (oldest) turnMaterials.delete(oldest);
          }
          turnMaterials.set(value.turnId, { materials: value.materials, materialsStatus: value.materialsStatus });
          if (value.turnId === liveTurn) drawLiveMaterials();
        } else if (value.turnId && value.turnId === watchTurn && !manualAnswer) {
          if (value.kind === "answerDelta" || value.kind === "sectionEnded") applyAnswerDelta(value);
          else if (value.kind === "turnEnded") {
            currentAnswerModel = value.model || currentAnswerModel;
            currentFallbackIndex = value.fallbackIndex ?? currentFallbackIndex;
            currentAnswerTTFT = value.ttftMs ?? currentAnswerTTFT;
            latestAnswerSpeed = value.charactersPerSecond;
            currentFallbackReason = value.fallbackReason ?? currentFallbackReason;
            drawMeetingModelStatus();
            liveOutcome = value.outcome;
            watchTurn = "";
            const outcome = value.outcome === "done" ? incompleteSectionOutcome ?? "done" : value.outcome;
            if (outcome === "done") announceLiveStatus(answerStatus(outcome));
            else {
              announceLiveStatus("");
              streamStatus = answerStatus(outcome);
            }
          }
        }
      }
      if (selectedTab === "focus" && authenticated) drawFocus();
    });
  } catch (error) {
    if (epoch === watchEpoch) {
      watchKey = "";
      if (failure(error).code === "unauthorized") onError(error);
      else scheduleWatchRetry(epoch, key);
    }
  }
}

function scheduleWatchRetry(epoch: number, key: string): void {
  const delay = watchRetryDelays[watchRetries++];
  streamStatus = delay === undefined
    ? "Связь с событиями не восстановлена. Обновите состояние встречи."
    : "Связь с событиями встречи прервана.";
  if (delay !== undefined) watchTimer = window.setTimeout(() => void resumeWatch(epoch, key), delay);
  else if (watchTurn) announceLiveStatus("");
  if (selectedTab === "focus" && authenticated) drawFocus();
}

async function reconcileGap(epoch: number, meeting: Meeting, turnId: string): Promise<void> {
  try {
    const current = await readActive();
    if (epoch !== watchEpoch) return;
    applyActive(current);
    if (epoch === watchEpoch && turnId && turnId === liveTurn && !manualAnswer) {
      const { answer } = await call<{ answer: TimelineEvent | null }>("history-turn", { meetingId: meeting.meetingId, turnId });
      if (epoch !== watchEpoch || turnId !== liveTurn || manualAnswer) return;
      if (answer) {
        liveAnswer = answer.text ?? "";
        liveOutcome = answer.outcome;
        liveSections.clear();
        for (const section of answer.sections ?? []) liveSections.set(section.section, { ...section, next: 0 });
        turnMaterials.set(turnId, answer);
        streamStatus = "Часть живых событий пропущена; показан ответ из истории.";
        drawLiveMaterials();
      }
    }
    if (selectedTab === "focus" && authenticated) drawFocus();
  } catch (error) {
    if (epoch === watchEpoch && failure(error).code === "unauthorized") onError(error);
  }
}

async function resumeWatch(epoch: number, key: string): Promise<void> {
  if (epoch !== watchEpoch || !allowsAccount() || !authenticated) return;
  watchTimer = undefined;
  try {
    const current = await readActive();
    if (epoch !== watchEpoch) return;
    const meeting = current.meeting;
    applyActive(current);
    if (!meeting?.canContinue || meetingKey(meeting) !== key) {
      if (!streamStatus) streamStatus = "Связь с прежней сессией потеряна. Проверьте историю встречи.";
      if (selectedTab === "focus") drawFocus();
      return;
    }
    await ensureWatch(meeting);
  } catch (error) {
    if (epoch !== watchEpoch || !authenticated) return;
    if (failure(error).code === "unauthorized") onError(error);
    else scheduleWatchRetry(epoch, key);
  }
}

async function streamCommand(op: "ask" | "ask-image" | "ask-last",
  args: Record<string, unknown>, title: string): Promise<void>
{
  manualAnswer = true;
  const epoch = ++turnEpoch;
  watchTurn = "";
  beginLiveTurn(title, "", performance.now());
  if (selectedTab === "focus") drawFocus();
  drawLiveMaterials();
  const unfinishedSections = new Set<AnswerSectionName>();
  let missedSectionPart = false;
  let frameCount = 0;
  function applyFrame(delta: DesktopEvent): void {
    if (delta.turnId && delta.turnId !== liveTurn) {
      if (liveTurn) return;
      liveTurn = delta.turnId;
      observedTurns.add(delta.turnId);
      drawLiveMaterials();
    }
    if (delta.section === "short" || delta.section === "detail") {
      const text = delta.textDelta ?? delta.text;
      const nextPart = liveSections.get(delta.section)?.next ?? 0;
      if (text && delta.partIndex !== nextPart) missedSectionPart = true;
      if (delta.sectionOutcome || (delta.kind === "sectionEnded" && delta.outcome)) unfinishedSections.delete(delta.section);
      else unfinishedSections.add(delta.section);
    }
    applyAnswerDelta(delta);
  }
  function paintAnswer(): void {
    if (selectedTab !== "focus") return;
    const restorePosition = preserveReadingPosition();
    drawLiveAnswer();
    restorePosition?.();
  }
  try {
    const result = await call<{ answerFrames?: DesktopEvent[] }>(op, args, (delta) => {
      if (epoch !== turnEpoch || !manualAnswer) return;
      frameCount++;
      applyFrame(delta);
      paintAnswer();
    });
    if (epoch === turnEpoch) {
      if (result.answerFrames && (result.answerFrames.length !== frameCount || missedSectionPart)) {
        liveAnswer = "";
        liveSections.clear();
        unfinishedSections.clear();
        incompleteSectionOutcome = undefined;
        missedSectionPart = false;
        for (const frame of result.answerFrames) applyFrame(frame);
        paintAnswer();
      }
      const hasAnswerText = Boolean(liveAnswer || liveSections.size);
      const complete = hasAnswerText && !unfinishedSections.size && !missedSectionPart;
      liveOutcome = incompleteSectionOutcome ?? (complete ? "done" : undefined);
      announceLiveStatus(liveOutcome ? answerStatus(liveOutcome) : "Завершение ответа не подтверждено.");
    }
  } catch (error) {
    if (epoch === turnEpoch) {
      const { code, message } = failure(error);
      liveOutcome = code === "cancelled" ? "cancelled" : code === "unavailable" ? undefined : "failed";
      // The existing feedback and connection status report command errors.
      announceLiveStatus("");
      if (code === "unavailable") {
        streamStatus = `${message} Итог запроса не подтверждён. Проверьте историю перед повторной отправкой.`;
        if (selectedTab === "focus") drawLiveActions();
        throw new UnconfirmedAnswerError(streamStatus);
      }
    }
    throw error;
  } finally { if (epoch === turnEpoch) manualAnswer = false; }
}

async function sendSnapshot(scope: Record<string, unknown>, attachmentId: number, text?: string): Promise<void> {
  await streamCommand("ask-image", { ...scope, opId: crypto.randomUUID(), attachmentId, text }, text || "Снимок области");
}

function bindLiveActions(): void {
  const token = view;
  byId("ask-last").onclick = () => void run(async () => {
    const question = lastQuestion;
    if (!question) return;
    const scope = await commandScope();
    await streamCommand("ask-last", { ...scope, opId: crypto.randomUUID(), expectedQuestionId: question.id }, question.text);
  });
  byId("auto").onclick = () => void run(async () => {
    const scope = await commandScope();
    await call("set-auto", { ...scope, opId: crypto.randomUUID(), enabled: !autoEnabled });
  });
  byId("snapshot").onclick = () => void run(async () => {
    if (privacy.status !== "verified" || !canCapture()) return;
    const asAttachment = focusPreferences.attachScreenshot;
    const scope = await commandScope();
    const generation = privacy.generation;
    forgetPreview();
    if (selectedTab === "focus") drawLiveActions();
    feedback("Выделите область экрана. Esc — отмена.");
    const value = await core.invoke<Preview>("capture_preview", { generation, meetingId: scope.meetingId, expectedEpoch: scope.expectedEpoch, asAttachment });
    if (generation !== privacy.generation || token !== view || !active?.meeting?.canContinue ||
      active.meeting.meetingId !== scope.meetingId || active.meeting.epoch !== scope.expectedEpoch) {
      await core.invoke("clear_attachment", { generation, attachmentId: value.id });
      return;
    }
    feedback("");
    if (!asAttachment) {
      await sendSnapshot(scope, value.id);
      return;
    }
    preview = value;
    previewExpiry = window.setTimeout(() => {
      forgetPreview();
      void core.invoke("clear_attachment", { generation, attachmentId: value.id });
      if (selectedTab === "focus" && authenticated) drawLiveActions();
    }, 90_000);
    drawLiveActions();
  });
  byId("snapshot-cancel").onclick = () => void run(async () => {
    const attachmentId = preview?.id;
    forgetPreview();
    if (attachmentId !== undefined) {
      await core.invoke("clear_attachment", { generation: privacy.generation, attachmentId });
    }
    if (selectedTab === "focus") drawLiveActions();
  });
}

function resetAudio(): void {
  audioEpoch++;
  playing = { microphone: false, system: false };
  transcript = [];
  pendingAudio.clear();
  audioLoss.clear();
  for (const track of tracks) {
    delete audioStatus[track];
    delete audioLevel[track];
    delete liveAudioPeak[track];
  }
}

function audioId(track: Track): string {
  return track === "microphone" ? "mic" : "system";
}

function drawRecentUtterance(): void {
  const last = transcript.at(-1);
  const recent = focusPreferences.recent && last?.text.trim() !== liveQuestion.trim() ? last : undefined;
  byId("recent-utterance").hidden = !recent;
  byId("recent-track").textContent = recent ? trackName[recent.track] : "";
  byId("recent-text").textContent = recent?.text ?? "";
}

function drawSignalWave(): void {
  const wave = byId("signal-wave");
  const peak = Math.max(0, ...tracks.map(track => playing[track] && !audioLoss.has(track) ? liveAudioPeak[track] ?? 0 : 0));
  const level = peak < 0.01 ? 0 : Math.min(1, peak * 3);
  wave.hidden = !active?.meeting?.canContinue || !tracks.some(track => playing[track]);
  wave.dataset.quiet = String(level === 0);
  wave.style.setProperty("--signal-level", String(level));
}

function drawAudio(): void {
  drawSignalWave();
  for (const track of tracks) {
    const prefix = audioId(track);
    const select = byId<HTMLSelectElement>(`${prefix}-source`);
    const button = byId<HTMLButtonElement>(`${prefix}-toggle`);
    const pending = pendingAudio.has(track);
    select.disabled = pending || playing[track] || !sources[track].length;
    button.disabled = pending || (!playing[track] && (!choices[track] || !canCapture()));
    button.setAttribute("aria-pressed", String(playing[track]));
    button.textContent = playing[track] ? "Выключить" : "Включить";
    byId<HTMLButtonElement>(`${prefix}-check`).disabled = pending || playing[track] || !choices[track];
    const level = byId<HTMLMeterElement>(`${prefix}-level`);
    level.hidden = audioLevel[track] === undefined;
    level.value = audioLevel[track] ?? 0;
    const status = byId(`${prefix}-status`);
    if (status.textContent !== (audioStatus[track] ?? "")) status.textContent = audioStatus[track] ?? "";
    const indicator = byId(`${prefix}-controls`);
    indicator.dataset.playing = String(playing[track]);
    indicator.dataset.lost = String(audioLoss.has(track));
    const action = track === "microphone" ? "Выбрать вход микрофона" : "Выбрать выход системного звука";
    byId(`${prefix}-tooltip`).textContent = `${action} и проверить уровень. ${trackName[track]} · ${audioStatus[track] || (playing[track] ? "Подключено" : "Выключено")}.`;
  }
  drawRecentUtterance();
  byId("transcript-empty").hidden = transcript.length > 0;
  const list = byId("live-transcript");
  list.replaceChildren(...transcript.map(({ track, text }) => {
    const item = document.createElement("li");
    const label = document.createElement("strong");
    label.textContent = trackName[track];
    item.append(label, text);
    return item;
  }));
}

async function runAudio(track: Track, action: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
  if (pendingAudio.has(track)) return;
  const epoch = audioEpoch;
  const isCurrent = () => epoch === audioEpoch;
  pendingAudio.add(track);
  if (selectedTab === "focus") drawAudio();
  try { await action(isCurrent); }
  catch (error) { if (isCurrent()) onError(error); }
  finally {
    if (isCurrent()) {
      pendingAudio.delete(track);
      if (selectedTab === "focus" && authenticated) drawAudio();
    }
  }
}

function bindAudio(): void {
  const currentView = view;
  const panel = byId("audio");
  const reload = byId<HTMLButtonElement>("load-sources");
  const discovery = byId("audio-sources-status");
  let opened: Track | undefined;
  let loading = false;
  let loaded = false;
  let discoveryError = "";
  function drawDiscovery(): void {
    const message = loading ? "Ищем источники…" : discoveryError || (loaded && opened && !sources[opened].length
      ? opened === "microphone" ? "Микрофоны не найдены." : "Выходы системного звука не найдены."
      : "");
    if (discovery.textContent !== message) discovery.textContent = message;
    reload.disabled = loading;
  }
  function showTrack(track?: Track): void {
    opened = track;
    panel.hidden = !track;
    for (const candidate of tracks) {
      const prefix = audioId(candidate);
      byId(`${prefix}-panel`).hidden = track !== candidate;
      byId(`${prefix}-controls`).setAttribute("aria-expanded", String(track === candidate));
    }
    drawDiscovery();
  }
  function closePanel(): void {
    if (!opened) return;
    const trigger = byId(`${audioId(opened)}-controls`);
    showTrack();
    trigger.focus({ preventScroll: true });
  }
  function dismissPanel(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !opened) return;
    event.preventDefault();
    closePanel();
  }
  function updateSources(): void {
    if (currentView !== view) return;
    for (const track of tracks) {
      const select = byId<HTMLSelectElement>(`${audioId(track)}-source`);
      select.replaceChildren(new Option("Выберите источник", ""),
        ...sources[track].map(source => new Option(source.label, source.id)));
      select.value = choices[track];
    }
    drawAudio();
  }
  async function loadAudio(): Promise<void> {
    if (loading || currentView !== view) return;
    loading = true;
    discoveryError = "";
    drawDiscovery();
    try {
      const found = await call<Record<Track, Source[]>>("audio-sources");
      if (currentView !== view) return;
      sources = found;
      loaded = true;
      for (const track of tracks) {
        if (!playing[track] && !sources[track].some(source => source.id === choices[track])) {
          choices[track] = sources[track].length === 1 ? sources[track][0]!.id : "";
          delete audioLevel[track];
        }
      }
      updateSources();
    } catch {
      discoveryError = "Не удалось получить список звуковых устройств. Обновите источники.";
    } finally {
      loading = false;
      if (currentView === view) drawDiscovery();
    }
  }
  reload.onclick = () => void loadAudio();
  panel.onkeydown = dismissPanel;
  for (const track of tracks) {
    const prefix = audioId(track);
    const trigger = byId(`${prefix}-controls`);
    trigger.onkeydown = dismissPanel;
    trigger.onclick = () => {
      if (opened === track) {
        closePanel();
        return;
      }
      showTrack(track);
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "nearest" });
      if (!loaded || !sources[track].length) void loadAudio();
    };
    byId<HTMLSelectElement>(`${prefix}-source`).onchange = (event) => {
      choices[track] = (event.currentTarget as HTMLSelectElement).value;
      delete audioLevel[track];
      delete audioStatus[track];
      audioLoss.delete(track);
      drawAudio();
    };
    byId(`${prefix}-check`).onclick = () => void runAudio(track, async (isCurrent) => {
      const sourceId = choices[track];
      delete audioLevel[track];
      audioStatus[track] = "Проверяем сигнал…";
      drawAudio();
      try {
        const { rms, peak } = await call<{ rms: number; peak: number }>("audio-level", { track, sourceId });
        if (!isCurrent() || choices[track] !== sourceId) return;
        audioLevel[track] = rms;
        audioStatus[track] = peak === 0 ? "Тишина" : "Сигнал есть";
      } catch (error) {
        if (isCurrent()) audioStatus[track] = failure(error).code === "cancelled" ? "Проверка остановлена" : "Сигнал недоступен";
        throw error;
      }
    });
    byId(`${prefix}-toggle`).onclick = () => void runAudio(track, async (isCurrent) => {
      if (playing[track]) {
        await call("audio-stop", { track });
        if (!isCurrent()) return;
        playing[track] = false;
        delete liveAudioPeak[track];
        audioLoss.delete(track);
        audioStatus[track] = "Остановлено";
      } else {
        if (!canCapture() || !choices[track]) return;
        const scope = await commandScope();
        if (!isCurrent()) return;
        delete audioLevel[track];
        delete liveAudioPeak[track];
        audioStatus[track] = "Подключение…";
        let stopped = false;
        let lost = false;
        await call("audio-start", { ...scope, track, sourceId: choices[track] }, (value) => {
          if (!isCurrent()) return;
          if (value.kind === "audio-signal") {
            liveAudioPeak[track] = Number.isFinite(value.peak) ? value.peak : 0;
            if (selectedTab === "focus") drawSignalWave();
            return;
          }
          if (value.kind === "audio-ready") {
            audioLoss.delete(track);
            audioStatus[track] = "Дорожка подключена";
          } else if (value.kind === "utterance" && value.text) {
            transcript = [...transcript.slice(-49), { track, text: value.text }];
          } else if (value.kind === "audio-loss") {
            lost = true;
            delete liveAudioPeak[track];
            audioLoss.add(track);
            audioStatus[track] = value.message || "Часть звука потеряна";
          } else if (value.kind === "audio-stopped") {
            stopped = true;
            delete liveAudioPeak[track];
            playing[track] = false;
            audioStatus[track] = lost ? "Запись прервана" : "Остановлено";
          }
          if (selectedTab === "focus") drawAudio();
        });
        if (!isCurrent()) return;
        playing[track] = !stopped;
      }
      if (selectedTab === "focus") drawAudio();
    });
  }
  updateSources();
}

const date = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });
const time = new Intl.DateTimeFormat("ru-RU", { timeStyle: "medium" });
const historyTime = new Intl.DateTimeFormat("ru-RU", { timeStyle: "short" });
const narrowHistory = window.matchMedia("(max-width: 730px)");
const partialAnswer: Record<string, string> = {
  cut: "Обрезан", cancelled: "Отменён", superseded: "Заменён другим ответом", failed: "Не завершён из-за ошибки",
};
type HistoryStep = "questions" | "answer" | "events";
type HistoryTurn = { key: string; turnId?: string; request?: TimelineEvent; answer?: TimelineEvent };

function historySourceId(turn: HistoryTurn): string | undefined {
  return turn.answer?.sourceQuestionId || turn.request?.sourceQuestionId;
}

function historyQuestion(turn: HistoryTurn, source?: TimelineEvent): string {
  if (source?.text?.trim()) return source.text;
  if (turn.request?.text?.trim()) return turn.request.text;
  if (turn.request?.kind === "screenshot") return "Вопрос по снимку";
  return turn.request ? "Вопрос без сохранённого текста" : "Ответ без сохранённого вопроса";
}

function historyQuestionMeta(turn: HistoryTurn, source?: TimelineEvent): string {
  const item = source ?? turn.request;
  if (!item) return "";
  const speaker = source ? (source.lane === "me" ? "Вы" : "Собеседник") : item.kind === "text" ? "Введён вручную" : "";
  return [historyTime.format(item.at), speaker].filter(Boolean).join(" · ");
}

function historyNote(container: HTMLElement, message: string): void {
  const note = document.createElement("p");
  note.className = "history-answer-note";
  note.textContent = message;
  container.append(note);
}

function renderHistoryAnswer(container: HTMLElement, item: TimelineEvent | undefined, meetingId: string): void {
  container.replaceChildren();
  if (!item) {
    historyNote(container, "Ответ ещё не сохранён.");
    return;
  }
  const headings = { short: "Короткий ответ", detail: "Полный ответ", answer: "Ответ" };
  const sections: (Omit<AnswerSection, "section"> & { section: AnswerSectionName | "answer" })[] = [];
  for (const name of ["short", "detail"] as const) {
    const section = item.turnId && item.sections?.find(section => section.section === name && section.text.trim());
    if (section) sections.push(section);
  }
  if (!sections.length) {
    const text = item.text?.trim() ? item.text : item.sections?.filter(part => part.text.trim()).map(part => part.text).join("\n\n");
    if (text) sections.push({ section: "answer", text });
  }
  for (const section of sections) {
    const block = document.createElement("section");
    block.className = "history-answer-part";
    block.dataset.historySection = section.section;
    const heading = document.createElement("h3");
    heading.textContent = headings[section.section];
    const answer = document.createElement("p");
    answer.className = "answer";
    answer.textContent = section.text;
    block.append(heading, answer);
    const partial = section.outcome && partialAnswer[section.outcome];
    if (partial) historyNote(block, partial);
    container.append(block);
  }
  if (!sections.length) historyNote(container, "Текст ответа не сохранился.");
  const outcome = item.outcome && partialAnswer[item.outcome];
  if (outcome && !sections.some(section => section.outcome === item.outcome)) historyNote(container, outcome);
  const materials = document.createElement("div");
  const turnId = item.turnId;
  renderMaterials(materials, item, turnId ? async (ref, output) => {
    const owner = view;
    try {
      const value = await call<{ text: string }>("history-material", { meetingId, turnId, documentId: ref.documentId,
        version: ref.documentVersion, fragmentId: ref.fragmentId });
      if (owner !== view || !output.isConnected) return;
      output.textContent = value.text;
    } catch (error) {
      if (owner !== view || !output.isConnected || output.parentElement?.closest("[hidden]")) return;
      if (failure(error).code !== "not_found") throw error;
      output.textContent = "Эта версия материала недоступна.";
    }
    output.hidden = false;
  } : undefined);
  if (!materials.hidden) container.append(materials);
}

function timelineRow(item: TimelineEvent, meetingId: string): HTMLLIElement | undefined {
  if (item.type === "service" && item.kind !== "lane_reconnect") return undefined;
  const row = document.createElement("li");
  row.id = `event-${item.id}`;
  row.tabIndex = -1;
  const name = document.createElement("strong");
  name.textContent = item.type === "utterance" ? (item.lane === "me" ? "Вы" : "Собеседник")
    : item.type === "answer" ? "Ответ" : item.type === "service" ? "Разрыв аудио" : item.kind === "screenshot" ? "Вопрос по снимку" : "Вопрос";
  const stamp = document.createElement("time");
  stamp.dateTime = new Date(item.at).toISOString();
  stamp.textContent = time.format(item.at);
  row.append(name, stamp);
  if (item.type === "answer") {
    const content = document.createElement("div");
    renderHistoryAnswer(content, item, meetingId);
    row.append(content);
  } else if (item.text) {
    const text = document.createElement("p");
    text.textContent = item.text;
    row.append(text);
  }
  return row;
}

function syncHistoryLayout(resized = false): void {
  const detail = document.getElementById("history-detail");
  if (!detail || detail.hidden) return;
  const questions = byId("history-questions");
  const reading = byId("history-answer");
  const answerTitle = byId("history-answer-title");
  const backToMeetings = byId("back");
  const backToQuestions = byId("history-back-to-questions");
  const focused = document.activeElement;
  const inEvents = detail.dataset.step === "events";
  if (resized && !inEvents && narrowHistory.matches) {
    if (questions.contains(focused)) detail.dataset.step = "questions";
    if (reading.contains(focused)) detail.dataset.step = "answer";
  }
  const answerOnly = narrowHistory.matches && detail.dataset.step === "answer";
  byId("history-reading-layout").hidden = inEvents;
  byId("history-timeline").hidden = !inEvents;
  byId("history-events-toggle").setAttribute("aria-pressed", String(inEvents));
  backToMeetings.hidden = answerOnly;
  backToQuestions.hidden = !answerOnly;
  questions.hidden = answerOnly;
  reading.hidden = !answerTitle.textContent || (narrowHistory.matches && !answerOnly);
  reading.tabIndex = narrowHistory.matches ? -1 : 0;
  if (resized && answerOnly && focused === backToMeetings) backToQuestions.focus();
  if (resized && !answerOnly && focused === backToQuestions) answerTitle.focus();
}

// Reuse each retained row so refresh does not disconnect its focused control.
function syncHistoryRows(list: HTMLElement, rows: HTMLElement[]): void {
  const focused = document.activeElement;
  const retained = new Set(rows);
  for (const child of Array.from(list.children)) {
    if (child instanceof HTMLElement && !retained.has(child)) child.remove();
  }
  let next = list.firstElementChild;
  for (const row of rows) {
    if (row === next) next = next.nextElementSibling;
    else list.insertBefore(row, next);
  }
  if (focused instanceof HTMLElement && list.contains(focused) && document.activeElement !== focused) {
    focused.focus({ preventScroll: true });
  }
}

narrowHistory.addEventListener("change", () => syncHistoryLayout(true));

function historyReader(meetingId: string): (events: TimelineEvent[], hasMore: boolean) => void {
  const detail = byId("history-detail");
  const questions = byId("history-questions");
  const turnList = byId("history-turns");
  const eventList = byId("history-events");
  const toggle = byId<HTMLButtonElement>("history-events-toggle");
  const answerTitle = byId("history-answer-title");
  const answerMeta = byId("history-answer-meta");
  const answerContent = byId("history-answer-content");
  const answerSource = byId<HTMLButtonElement>("history-answer-source");
  const empty = byId("history-empty");
  const timelineRows = new Map<string, HTMLLIElement>();
  const sourceLinks = new Map<string, HTMLButtonElement>();
  const questionRows = new Map<string, HTMLLIElement>();
  const turnButtons = new Map<string, HTMLButtonElement>();
  const turns = new Map<string, HistoryTurn>();
  const sources = new Map<string, TimelineEvent>();
  let selected: string | undefined;
  let renderedAnswerId: string | null | undefined;
  let stepBeforeEvents: HistoryStep = "questions";
  let questionOffset: number | undefined;
  let questionScrollTop = 0;

  function setStep(step: HistoryStep): void {
    detail.dataset.step = step;
    syncHistoryLayout();
  }

  function jumpToEvent(id?: string): void {
    const row = id ? timelineRows.get(id) : undefined;
    if (detail.dataset.step !== "events") {
      stepBeforeEvents = detail.dataset.step === "answer" ? "answer" : "questions";
      setStep("events");
    }
    const target = row ?? byId("history-timeline-title");
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
  }

  function getSource(turn: HistoryTurn): TimelineEvent | undefined {
    const questionId = historySourceId(turn);
    return questionId ? sources.get(questionId) : undefined;
  }

  function drawSelection(): void {
    for (const [key, button] of turnButtons) {
      if (key === selected) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
    const turn = selected ? turns.get(selected) : undefined;
    const source = turn && getSource(turn);
    const question = turn ? historyQuestion(turn, source) : "";
    const metadata = turn ? historyQuestionMeta(turn, source) : "";
    if (answerTitle.textContent !== question) answerTitle.textContent = question;
    if (answerMeta.textContent !== metadata) answerMeta.textContent = metadata;
    answerMeta.hidden = !metadata;
    const answerId = turn?.answer?.id ?? null;
    if (renderedAnswerId !== answerId) {
      const focusInAnswer = answerContent.contains(document.activeElement);
      renderHistoryAnswer(answerContent, turn?.answer, meetingId);
      renderedAnswerId = answerId;
      if (focusInAnswer) answerTitle.focus({ preventScroll: true });
    }
    answerSource.hidden = !turn || !historySourceId(turn);
    answerSource.disabled = !source;
    answerSource.title = source ? "" : "Связанная реплика не загружена или отсутствует.";
    answerSource.onclick = () => { if (source) jumpToEvent(source.id); };
  }

  function chooseTurn(key: string, button: HTMLButtonElement): void {
    const changed = selected !== key;
    selected = key;
    questionScrollTop = surface.scrollTop;
    questionOffset = button.getBoundingClientRect().top - surface.getBoundingClientRect().top;
    drawSelection();
    setStep("answer");
    if (narrowHistory.matches) answerTitle.focus();
    else if (changed) {
      byId("history-answer").scrollTop = 0;
      answerTitle.scrollIntoView({ block: "nearest" });
    }
  }

  function questionRow(turn: HistoryTurn): HTMLLIElement {
    const existing = questionRows.get(turn.key);
    if (existing) return existing;
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    if (turn.turnId) button.dataset.turnId = turn.turnId;
    else if (turn.answer) button.dataset.answerId = turn.answer.id;
    else if (turn.request) button.dataset.requestId = turn.request.id;
    button.onclick = () => chooseTurn(turn.key, button);
    const meta = document.createElement("span");
    meta.className = "muted";
    row.append(button);
    button.append(meta, document.createElement("span"));
    questionRows.set(turn.key, row);
    turnButtons.set(turn.key, button);
    return row;
  }

  function gapRow(key: string, event: TimelineEvent): HTMLLIElement {
    const existing = questionRows.get(key);
    if (existing) return existing;
    const row = document.createElement("li");
    row.className = "history-gap history-answer-note";
    const stamp = document.createElement("time");
    stamp.dateTime = new Date(event.at).toISOString();
    stamp.textContent = historyTime.format(event.at);
    row.append("Разрыв аудио", stamp);
    questionRows.set(key, row);
    return row;
  }

  byId("history-back-to-questions").onclick = () => {
    const button = selected ? turnButtons.get(selected) : undefined;
    setStep("questions");
    surface.scrollTop = questionScrollTop;
    if (button && questionOffset !== undefined) {
      surface.scrollTop += button.getBoundingClientRect().top - surface.getBoundingClientRect().top - questionOffset;
    }
    (button ?? byId("history-questions-title")).focus({ preventScroll: true });
  };
  toggle.onclick = () => {
    if (detail.dataset.step === "events") setStep(stepBeforeEvents);
    else jumpToEvent();
  };

  return (events, hasMore) => {
    const visibleList = detail.dataset.step === "events" ? eventList : turnList;
    const scroller = visibleList === turnList && !narrowHistory.matches ? questions : surface;
    const viewport = surface.getBoundingClientRect();
    const visibleArea = scroller.getBoundingClientRect();
    const visibleTop = Math.max(viewport.top, visibleArea.top);
    const visibleBottom = Math.min(viewport.bottom, visibleArea.bottom);
    const anchor = Array.from(visibleList.children).find(row => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > visibleTop && rect.top < visibleBottom;
    });
    const anchorTop = anchor?.getBoundingClientRect().top;
    turns.clear();
    sources.clear();
    const entries: (HistoryTurn | { key: string; gap: TimelineEvent })[] = [];
    const currentRows: HTMLLIElement[] = [];
    const currentEventIds = new Set<string>();
    for (const item of events) {
      if (item.type === "utterance" && item.questionId) sources.set(item.questionId, item);
      if (item.type === "service" && item.kind === "lane_reconnect") entries.push({ key: `gap:${item.id}`, gap: item });
      if (item.type === "request" || item.type === "answer") {
        const key = item.turnId ? `turn:${item.turnId}` : `${item.type}:${item.id}`;
        const turn = turns.get(key) ?? { key, turnId: item.turnId };
        if (!turns.has(key)) entries.push(turn);
        turns.set(key, turn);
        if (item.type === "request") turn.request ??= item;
        else turn.answer = item;
      }
      const row = timelineRows.get(item.id) ?? timelineRow(item, meetingId);
      if (row) {
        timelineRows.set(item.id, row);
        currentRows.push(row);
        currentEventIds.add(item.id);
      }
    }
    for (const id of timelineRows.keys()) {
      if (!currentEventIds.has(id)) { timelineRows.delete(id); sourceLinks.delete(id); }
    }
    for (const item of events) {
      const row = timelineRows.get(item.id);
      if (!row || (item.type !== "answer" && !item.sourceQuestionId)) continue;
      const request = item.turnId ? turns.get(`turn:${item.turnId}`)?.request : undefined;
      const questionId = item.sourceQuestionId || request?.sourceQuestionId;
      const target = (questionId ? sources.get(questionId)?.id : undefined) ?? (item.type === "answer" ? request?.id : undefined);
      const jump = sourceLinks.get(item.id) ?? document.createElement("button");
      jump.type = "button";
      jump.textContent = target && target === request?.id ? "К вопросу" : "К реплике";
      jump.disabled = !target;
      jump.title = target ? "" : "Связанный источник не загружен или отсутствует.";
      jump.onclick = () => { if (target) jumpToEvent(target); };
      if (!sourceLinks.has(item.id)) { sourceLinks.set(item.id, jump); row.append(jump); }
    }
    syncHistoryRows(eventList, currentRows);
    toggle.disabled = false;
    byId("history-events-empty").hidden = currentRows.length > 0 || hasMore;

    const currentKeys = new Set(entries.map(entry => entry.key));
    for (const key of questionRows.keys()) {
      if (!currentKeys.has(key)) { questionRows.delete(key); turnButtons.delete(key); }
    }
    syncHistoryRows(turnList, entries.map(entry => {
      if ("gap" in entry) return gapRow(entry.key, entry.gap);
      const row = questionRow(entry);
      const source = getSource(entry);
      const button = turnButtons.get(entry.key)!;
      const meta = button.firstElementChild as HTMLElement;
      meta.textContent = historyQuestionMeta(entry, source);
      meta.hidden = !meta.textContent;
      button.lastElementChild!.textContent = historyQuestion(entry, source);
      return row;
    }));
    if (!selected || !turns.has(selected)) selected = turns.keys().next().value;
    if (!selected && detail.dataset.step === "answer") detail.dataset.step = "questions";
    if (!selected && stepBeforeEvents === "answer") stepBeforeEvents = "questions";
    empty.hidden = turns.size > 0;
    empty.textContent = hasMore ? "На загруженных страницах пока нет сохранённых вопросов и ответов."
      : "В этой встрече нет сохранённых вопросов и ответов.";
    drawSelection();
    syncHistoryLayout();
    if (anchor?.isConnected && anchorTop !== undefined) {
      scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    }
  };
}

async function showHistory(meetingId?: string, returnToList?: () => void, notice?: string): Promise<void> {
  let token = render("history");
  async function whileCurrent(action: () => Promise<void>): Promise<void> {
    const owner = token;
    if (owner !== view) return;
    try { await action(); }
    catch (error) { if (owner === view) throw error; }
  }
  select("history");
  const title = byId("history-title");
  title.tabIndex = -1;
  if (meetingId) title.textContent = "Хронология";
  title.focus();
  const list = byId("history-items");
  list.hidden = Boolean(meetingId);
  byId("history-actions").hidden = !meetingId;
  const more = byId("more");
  let cursor: string | null = null;
  const loadedEvents = new Map<string, TimelineEvent>();
  const showDetail = meetingId ? historyReader(meetingId) : undefined;
  const refreshReview = meetingId ? mountHistoryReview(byId("history-review"), meetingId, {
    read: () => call<HistoryReview>("history-review", { meetingId }),
    request: () => call<HistoryReview>("history-review-request", { meetingId }),
    continueReview: () => call<HistoryReview>("history-review-request", { meetingId, continuePartial: true }),
    source: eventId => call<{ event: ReviewSource }>("history-event", { meetingId, eventId }),
    isCurrent: () => authenticated && token === view,
    isNotFound: error => failure(error).code === "not_found",
  }) : undefined;
  activeReviewHandle = refreshReview;
  const summary = byId("summary");
  const getSummary = byId<HTMLButtonElement>("get-summary");
  const refresh = byId("refresh-history");
  const deletion = byId("delete-history");
  const confirmation = byId("delete-history-confirm");
  const cancelDelete = byId("cancel-delete-history");
  let summaryState: HistorySummary["state"] = "missing";
  const drawSummary = (result: HistorySummary): void => {
    if (token !== view) return;
    summaryState = result.state;
    const messages: Partial<Record<HistorySummary["state"], string>> = {
      empty: "Для сводки пока нет сохранённых реплик или ответов.",
      pending: "Сводка готовится.",
      failed: "Не удалось составить сводку. Можно повторить.",
      outdated: "В истории появились новые записи. Составьте сводку заново.",
    };
    summary.textContent = result.state === "ready" ? result.text ?? "" : messages[result.state] ?? "";
    summary.hidden = !summary.textContent;
    getSummary.hidden = result.state === "not_applicable" || result.state === "ready";
    getSummary.disabled = false;
    getSummary.textContent = result.state === "pending" ? "Проверить готовность" : "Сделать сводку";
  };
  const loadSummary = async (): Promise<void> => {
    if (meetingId) drawSummary(await call<HistorySummary>("history-summary", { meetingId }));
  };
  getSummary.onclick = () => void run(() => whileCurrent(async () => {
    if (!meetingId) return;
    if (summaryState === "pending") { await loadSummary(); return; }
    drawSummary({ state: "pending" });
    getSummary.disabled = true;
    try { drawSummary(await call<HistorySummary>("summarize", { meetingId })); }
    catch (error) { drawSummary({ state: "failed" }); throw error; }
  }));
  deletion.onclick = () => {
    confirmation.hidden = false;
    cancelDelete.focus();
  };
  cancelDelete.onclick = () => { confirmation.hidden = true; deletion.focus(); };
  byId("confirm-delete-history").onclick = () => void run(async () => {
    if (!meetingId || confirmation.hidden) return;
    try { await call("history-delete", { meetingId }); }
    catch (error) { if (token === view && failure(error).code !== "not_found") throw error; }
    if (token !== view) return;
    await showHistory(undefined, undefined, "Встреча удалена из истории.");
  });
  function appendTimeline(events: TimelineEvent[], replace = false): void {
    if (replace) loadedEvents.clear();
    for (const item of events) {
      if (!loadedEvents.has(item.id)) loadedEvents.set(item.id, item);
    }
    byId("history-detail").hidden = false;
    showDetail?.(Array.from(loadedEvents.values()), Boolean(cursor));
  }
  function drawMeeting(meeting: Summary): void {
    title.textContent = meeting.title || "Хронология";
    deletion.hidden = meeting.state !== "closed";
  }
  async function load(): Promise<void> {
    const args = cursor ? { cursor } : {};
    if (meetingId) {
      const result = await call<Detail>("history-detail", { ...args, meetingId });
      if (token !== view) return;
      drawMeeting(result.meeting);
      cursor = result.nextCursor;
      appendTimeline(result.events);
    } else {
      const result = await call<HistoryPage>("history", args);
      if (token !== view) return;
      if (!cursor && !result.meetings.length) feedback("В истории пока нет встреч.");
      for (const meeting of result.meetings) {
        const row = document.createElement("li");
        const button = document.createElement("button");
        button.textContent = `${meeting.title || "Встреча"} · ${date.format(new Date(meeting.startedAt))}`;
        button.onclick = () => void run(async () => {
          if (token !== view) return;
          // Keep loaded pages only while their detail screen owns the way back.
          const children = Array.from(surface.childNodes);
          const scrollTop = surface.scrollTop;
          await showHistory(meeting.id, () => {
            disposeActiveReview();
            token = ++view;
            surface.dataset.view = "history";
            surface.replaceChildren(...children);
            select("history");
            surface.scrollTop = scrollTop;
            button.focus({ preventScroll: true });
          });
        });
        row.append(button);
        list.append(row);
      }
      cursor = result.nextCursor;
    }
    more.hidden = !cursor;
  }
  const back = byId("back");
  back.hidden = !meetingId;
  back.onclick = () => void run(async () => {
    if (token !== view) return;
    if (returnToList) returnToList();
    else await showHistory();
  });
  more.onclick = () => void run(() => whileCurrent(load));
  refresh.onclick = () => void run(() => whileCurrent(async () => {
    if (!meetingId) return;
    const previousLast = Array.from(loadedEvents.keys()).at(-1);
    const complete = !cursor && Boolean(previousLast);
    let next: string | null = null;
    let meeting: Summary | undefined;
    const refreshed: TimelineEvent[] = [];
    do {
      const page: Detail = await call("history-detail", { meetingId, ...(next ? { cursor: next } : {}) });
      if (token !== view) return;
      meeting = page.meeting;
      refreshed.push(...page.events);
      next = page.nextCursor;
      if (!complete && page.events.some(item => item.id === previousLast)) break;
    } while (next && previousLast);
    if (meeting) drawMeeting(meeting);
    cursor = next;
    appendTimeline(refreshed, true);
    more.hidden = !cursor;
    void refreshReview?.();
    await loadSummary();
  }));
  await whileCurrent(async () => {
    await load();
    if (token !== view) return;
    void refreshReview?.();
    await loadSummary();
    if (token === view && notice) feedback(notice);
  });
}

byId("focus-tab").onclick = () => {
  if (authenticated && allowsAccount()) {
    if (surface.dataset.view !== "focus") showFocus();
    const currentView = view;
    if (!active || !context) void refreshFocus(currentView).catch(error => {
      if (currentView === view) onError(error);
    });
  }
};
document.addEventListener("keydown", key => {
  if (key.defaultPrevented || key.repeat || key.isComposing || composingQuestion ||
      !key.ctrlKey || key.metaKey || key.getModifierState("AltGraph")) return;
  if (!authenticated || !allowsAccount() || surface.dataset.view !== "focus" ||
      !active?.meeting?.canContinue || busy || surface.querySelector("dialog[open]") ||
      !byId("end-confirm").hidden || !byId("replace-confirm").hidden) return;
  for (const shortcut of focusShortcuts) {
    const modifier = focusPreferences.shortcuts[shortcut.setting];
    if (key.code !== `Digit${shortcut.digit}` || key.shiftKey !== (modifier === "Shift") ||
        key.altKey !== (modifier === "Alt")) continue;
    const button = byId<HTMLButtonElement>(shortcut.button);
    if (button.disabled) return;
    key.preventDefault();
    button.click();
    return;
  }
});
byId("history-tab").onclick = () => {
  if (authenticated && allowsAccount()) void run(() => showHistory());
};
byId("size").onclick = () => void changeWindowMode();
function drawInputState(status: InputState): void {
  inputState = status;
  const button = document.getElementById("click-through") as HTMLButtonElement | null;
  if (button) {
    button.disabled = changingInput || (!status.clickThroughAvailable && !status.clickThrough);
    button.setAttribute("aria-pressed", String(status.clickThrough));
    button.title = status.clickThroughReason ?? `${status.clickThroughShortcut} — переключить сквозные клики`;
  }
  const hint = document.getElementById("click-through-hint");
  if (hint) {
    hint.textContent = status.clickThroughReason
      ?? `Сочетание клавиш: ${status.clickThroughShortcut} — включить или отключить сквозные клики.`;
  }
  byId("size").title = status.modeShortcutRegistered ? `${status.modeShortcut}. ${status.reason}` : "Сочетание смены размера недоступно";
  const note = byId("input-status");
  note.textContent = status.clickThrough ? `Клики проходят сквозь окно · ${status.clickThroughShortcut} — вернуть управление` : "";
  note.hidden = !note.textContent;
}
async function toggleClickThrough(): Promise<void> {
  if (!inputState || changingInput) return;
  const previous = inputState;
  changingInput = true;
  drawInputState(previous);
  let problem = "";
  try {
    inputState = await core.invoke<InputState>("set_click_through", { enabled: !previous.clickThrough });
  } catch (error) {
    inputState = await core.invoke<InputState>("input_state").catch(() => previous);
    problem = failure(error).message;
  } finally {
    changingInput = false;
    drawInputState(inputState ?? previous);
    if (problem) {
      const note = byId("input-status");
      note.textContent = [problem, note.textContent].filter(Boolean).join(" · ");
      note.hidden = false;
    }
  }
}
// Linux X11 + WebKitGTK: force a full compositor repaint on focus/dialog close so transparent backbuffer clears cleanly.
const refreshCompositor = (): void => {
  requestAnimationFrame(() => {
    const root = document.documentElement;
    const shell = document.querySelector<HTMLElement>(".shell");
    root.style.opacity = "0.998";
    if (shell) shell.style.transform = "translateZ(0.01px)";
    requestAnimationFrame(() => {
      root.style.opacity = "";
      if (shell) shell.style.transform = "";
    });
  });
};
window.addEventListener("focus", refreshCompositor);
window.addEventListener("blur", refreshCompositor);
document.addEventListener("visibilitychange", refreshCompositor);
byId("quit").onclick = () => void core.invoke("quit");
drawFocusPreferences();
showNeutral();
byId<HTMLButtonElement>("visible-window-retry").onclick = event => void retryProtection(event.currentTarget as HTMLButtonElement);
const initialPrivacy: { ready: boolean; pending?: Privacy } = { ready: false };
await event.listen<Privacy>("privacy-state", ({ payload }) => {
  if (initialPrivacy.ready) updatePrivacy(payload);
  else if (!initialPrivacy.pending || payload.generation > initialPrivacy.pending.generation) initialPrivacy.pending = payload;
});
await event.listen<InputState>("input-state", ({ payload }) => drawInputState(payload));
await event.listen<WindowMode>("window-mode", ({ payload }) => setWindowPreference(payload));
await event.listen<{ state: string; generation: number; message: string }>("sidecar-status", ({ payload }) => {
  if (payload.generation !== privacy.generation) return;
  const statusEl = document.getElementById("input-status");
  if (!statusEl) return;
  if (payload.state === "restarting" || payload.state === "failed") {
    captureApprovedFor = "";
    resetAudio();
    resetWatch();
    forgetPreview();
    if (authenticated && surface.dataset.view === "focus") drawFocus();
    statusEl.textContent = payload.message;
    statusEl.hidden = false;
  } else if (payload.state === "ready") {
    if (inputState) drawInputState(inputState);
    else statusEl.hidden = true;
    if (authenticated) {
      const generation = privacy.generation;
      const epoch = sessionEpoch;
      void (async () => {
        const restored = await call<{ restored?: boolean }>("restore-session").catch(() => undefined);
        if (!authenticated || generation !== privacy.generation || epoch !== sessionEpoch) return;
        if (!restored?.restored) {
          clearSession();
          showLogin();
        } else await refreshFocus();
      })();
    }
  }
});
if (focusPreferences.expanded) await changeWindowMode(true);
drawInputState(await core.invoke<InputState>("input_state"));
const initial = await core.invoke<Privacy & { modeRevision?: number; fitTicket?: number; appVersion?: string }>("privacy_state");
appVersion = typeof initial.appVersion === "string" ? initial.appVersion : "";
modeRevision = Math.max(modeRevision, initial.modeRevision ?? 0);
fitTicket = Math.max(fitTicket, initial.fitTicket ?? 0);
initialPrivacy.ready = true;
const latestPrivacy = initialPrivacy.pending;
updatePrivacy(latestPrivacy && latestPrivacy.generation > initial.generation ? latestPrivacy : initial);
