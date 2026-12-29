type Evidence = { eventId: string; quote: string; turnId?: string | null; offsetMs?: number | null; segmentOffset?: number };
type ReviewItem = { kind: "topic" | "observation" | "recommendation"; text: string; evidence: Evidence[] };
type QuestionCoverageStatus = "answered" | "partial" | "interrupted" | "unanswered_in_recording" | "unclear_attribution";
type QuestionCoverage = { question: string; status: QuestionCoverageStatus; summary: string; evidence: Evidence[] };
type ObservedGap = { topic: string; gap: string; evidence: Evidence[] };
type PracticeTopic = { topic: string; priority: "high" | "medium" | "low"; recommendation: string; evidence: Evidence[] };

type ReviewV2Progress = {
  totalEligibleEvents: number;
  excludedEvents: number;
  coveredEvents: number;
  coveredSegments: number;
  totalSegments: number;
  plannedChunks: number;
  completedChunks: number;
  maxChunksBudget: number;
};

type ReviewV2Coverage = ReviewV2Progress & {
  complete: boolean;
  partial: boolean;
  deliveryConfirmed: false;
  reviewVersion: 2;
  legacy: false;
  storedEventsAtLeast: number;
  includedEvents: number;
  truncated: boolean;
};

type ReviewWorkerHealth = {
  workerOnline: boolean;
  compatibleWorkerOnline: boolean;
  modelReady: boolean;
  modelStatus: "verified" | "unknown" | "unavailable";
  lastError?: string | null;
};

type ReviewSimpleStatus = "not_applicable" | "unavailable" | "missing" | "pending" | "outdated" | "empty" | "failed";

export type HistoryReview =
  | { state: ReviewSimpleStatus; excludedEvents?: number }
  | { state: "worker_unavailable"; workerHealth?: ReviewWorkerHealth }
  | { state: "rate_limited"; retryAfterSeconds: number }
  | {
    state: "pending";
    reviewVersion: 2;
    processingStage: "legacy" | "queued" | "chunking" | "synthesizing" | "partial" | "ready" | "failed";
    workerOnline: boolean;
    modelReady: boolean;
    modelStatus: "verified" | "unknown" | "unavailable";
    progress: ReviewV2Progress;
  }
  | {
    state: "failed";
    reviewVersion: 2;
    processingStage: "failed";
    failureCode: string;
    progress: ReviewV2Progress;
  }
  | {
    state: "ready";
    meetingId: string;
    reviewVersion: 1;
    legacy?: true;
    coverage: { includedEvents: number; storedEventsAtLeast: number; truncated: boolean; legacy?: true; partial?: true };
    items: ReviewItem[];
  }
  | {
    state: "ready" | "partial";
    meetingId: string;
    reviewVersion: 2;
    legacy?: false;
    canContinue?: boolean;
    coverage: ReviewV2Coverage;
    items: ReviewItem[];
    questionCoverage?: QuestionCoverage[];
    observedGaps?: ObservedGap[];
    practiceTopics?: PracticeTopic[];
  };

export type ReviewSource = {
  id: string; meetingId: string; at: number; type: string; text?: string; lane?: string;
};

export type ReviewHandle = (() => Promise<void>) & { dispose(): void };

type ReviewApi = {
  read(): Promise<HistoryReview>;
  request(): Promise<HistoryReview>;
  continueReview?: () => Promise<HistoryReview>;
  source(eventId: string): Promise<{ event: ReviewSource }>;
  isCurrent(): boolean;
  isNotFound(error: unknown): boolean;
  pollIntervalMs?: number;
};

const MAX_POLL_CYCLES = 40;
const DEFAULT_POLL_MS = 2_500;
const MAX_POLL_MS = 10_000;

const statusText: Record<ReviewSimpleStatus, string> = {
  not_applicable: "",
  unavailable: "Разбор пока недоступен.",
  missing: "",
  pending: "Разбор готовится.",
  outdated: "Записи встречи изменились. Разбор нужно сделать заново.",
  empty: "Нет сохранённых реплик или ответов для разбора.",
  failed: "Не удалось подготовить разбор.",
};

const stageLabels: Record<string, string> = {
  queued: "В очереди на обработку",
  chunking: "Анализ фрагментов встречи",
  synthesizing: "Сборка итогового разбора",
  partial: "Частичный разбор",
  ready: "Готово",
  failed: "Ошибка обработки",
  legacy: "Прежняя версия v1",
};

const kinds: Record<ReviewItem["kind"], string> = {
  topic: "Тема", observation: "Наблюдение", recommendation: "Рекомендация",
};

const questionStatusLabels: Record<QuestionCoverageStatus, string> = {
  answered: "Отвечен",
  partial: "Частично",
  interrupted: "Прерван",
  unanswered_in_recording: "Нет ответа в записи",
  unclear_attribution: "Неясный спикер",
};

const priorityLabels: Record<PracticeTopic["priority"], string> = {
  high: "Высокий приоритет",
  medium: "Средний приоритет",
  low: "Низкий приоритет",
};

const sourceTime = new Intl.DateTimeFormat("ru-RU", { timeStyle: "medium" });

export function mountHistoryReview(root: HTMLElement, meetingId: string, api: ReviewApi): ReviewHandle {
  const title = root.querySelector<HTMLElement>("#review-title")!;
  const status = root.querySelector<HTMLElement>("#review-status")!;
  const progressLine = root.querySelector<HTMLElement>("#review-progress");
  const action = root.querySelector<HTMLButtonElement>("#review-action")!;
  const continueButton = root.querySelector<HTMLButtonElement>("#review-continue");
  const content = root.querySelector<HTMLElement>("#review-content")!;
  const items = root.querySelector<HTMLOListElement>("#review-items")!;
  const sectionsRoot = root.querySelector<HTMLElement>("#review-sections");
  const sourcePanel = root.querySelector<HTMLElement>("#review-source")!;
  const sourceTitle = root.querySelector<HTMLElement>("#review-source-title")!;
  const sourceStatus = root.querySelector<HTMLElement>("#review-source-status")!;
  const sourceText = root.querySelector<HTMLElement>("#review-source-text")!;
  const sourceBack = root.querySelector<HTMLButtonElement>("#review-source-back")!;

  let sequence = 0;
  let loading = false;
  let refreshQueued = false;
  let readOnly = true;
  let disposed = false;
  let pollTimer: number | undefined;
  let pollCount = 0;
  let origin: HTMLButtonElement | undefined;

  const isActive = (): boolean => !disposed && root.isConnected && api.isCurrent();

  function stopPolling(): void {
    if (pollTimer !== undefined) {
      window.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  }

  function schedulePoll(): void {
    stopPolling();
    if (!isActive() || pollCount >= MAX_POLL_CYCLES) return;
    const base = api.pollIntervalMs ?? DEFAULT_POLL_MS;
    const delay = Math.min(MAX_POLL_MS, base + Math.floor(pollCount / 5) * 1_000);
    pollCount++;
    pollTimer = window.setTimeout(() => {
      pollTimer = undefined;
      if (!isActive()) return;
      void load("read", true);
    }, delay);
  }

  function closeSource(): void {
    sourcePanel.hidden = true;
    sourceStatus.textContent = "";
    sourceText.textContent = "";
    content.hidden = false;
    origin = undefined;
  }

  sourceBack.onclick = () => {
    sequence++;
    const backTo = origin;
    closeSource();
    backTo?.focus();
  };

  async function openSource(reference: Evidence, trigger: HTMLButtonElement): Promise<void> {
    if (!isActive() || loading) return;
    const request = ++sequence;
    origin = trigger;
    content.hidden = true;
    sourcePanel.hidden = false;
    sourceTitle.textContent = "Исходное событие";
    sourceStatus.textContent = "Загружаем событие…";
    sourceText.textContent = "";
    sourceTitle.focus();
    try {
      const { event } = await api.source(reference.eventId);
      if (request !== sequence || !isActive()) return;
      // A later edit can remove the quote between reading the review and opening its source.
      if (event.meetingId !== meetingId || event.id !== reference.eventId || !event.text?.includes(reference.quote)) {
        sourceStatus.textContent = "Исходная цитата больше недоступна. Обновите хронологию.";
        return;
      }
      const label = event.type === "answer" ? "Ответ ассистента" : event.type === "request" ? "Запрос"
        : event.lane === "me" ? "Ваша реплика" : event.lane === "them" ? "Реплика собеседника" : "Реплика";
      sourceTitle.textContent = Number.isFinite(event.at) ? `${label} · ${sourceTime.format(event.at)}` : label;
      sourceStatus.textContent = "";
      sourceText.textContent = event.text;
    } catch (error) {
      if (request !== sequence || !isActive()) return;
      sourceStatus.textContent = api.isNotFound(error) ? "Исходное событие больше недоступно. Обновите хронологию."
        : "Не удалось загрузить исходное событие.";
    }
  }

  function buildEvidenceList(evidence: Evidence[]): HTMLUListElement {
    const references = document.createElement("ul");
    for (const reference of evidence) {
      const entry = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `«${reference.quote}»`;
      button.title = "Открыть исходное событие";
      button.onclick = () => void openSource(reference, button);
      entry.append(button);
      references.append(entry);
    }
    return references;
  }

  function setProgress(text: string): void {
    if (!progressLine) return;
    progressLine.textContent = text;
    progressLine.hidden = !text;
  }

  function appendFormattedInline(target: HTMLElement, text: string): void {
    const tokenRe = /\*\*(.+?)\*\*|`([^`]+)`|\*([^*\n]+)\*/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > last) target.append(document.createTextNode(text.slice(last, match.index)));
      if (match[1] !== undefined) {
        const el = document.createElement("strong");
        el.textContent = match[1];
        target.append(el);
      } else if (match[2] !== undefined) {
        const el = document.createElement("code");
        el.textContent = match[2];
        target.append(el);
      } else if (match[3] !== undefined) {
        const el = document.createElement("em");
        el.textContent = match[3];
        target.append(el);
      }
      last = tokenRe.lastIndex;
    }
    if (last < text.length) target.append(document.createTextNode(text.slice(last)));
  }

  function renderFindings(result: Extract<HistoryReview, { state: "ready" | "partial" }>): void {
    if (result.meetingId !== meetingId || (result.reviewVersion !== 1 && result.reviewVersion !== 2)) {
      throw new Error("Unsupported review");
    }
    for (const item of result.items) {
      const row = document.createElement("li");
      const category = document.createElement("strong");
      category.textContent = kinds[item.kind];
      const text = document.createElement("p");
      appendFormattedInline(text, item.text);
      row.append(category, text, buildEvidenceList(item.evidence));
      items.append(row);
    }
    if (!sectionsRoot || result.reviewVersion !== 2) return;

    const appendSection = (headingText: string, rows: HTMLLIElement[]) => {
      if (!rows.length) return;
      const section = document.createElement("section");
      section.className = "review-subsection";
      const heading = document.createElement("h3");
      heading.textContent = headingText;
      const list = document.createElement("ol");
      list.append(...rows);
      section.append(heading, list);
      sectionsRoot.append(section);
    };

    appendSection("Покрытие вопросов", (result.questionCoverage ?? []).map((entry) => {
      const row = document.createElement("li");
      const heading = document.createElement("strong");
      heading.textContent = `${questionStatusLabels[entry.status]} · ${entry.question}`;
      const summary = document.createElement("p");
      appendFormattedInline(summary, entry.summary);
      row.append(heading, summary, buildEvidenceList(entry.evidence));
      return row;
    }));

    appendSection("Выявленные пробелы", (result.observedGaps ?? []).map((entry) => {
      const row = document.createElement("li");
      const heading = document.createElement("strong");
      heading.textContent = entry.topic;
      const detail = document.createElement("p");
      appendFormattedInline(detail, entry.gap);
      row.append(heading, detail, buildEvidenceList(entry.evidence));
      return row;
    }));

    appendSection("Темы для практики", (result.practiceTopics ?? []).map((entry) => {
      const row = document.createElement("li");
      const heading = document.createElement("strong");
      heading.textContent = `${entry.topic} · ${priorityLabels[entry.priority]}`;
      const rec = document.createElement("p");
      appendFormattedInline(rec, entry.recommendation);
      row.append(heading, rec, buildEvidenceList(entry.evidence));
      return row;
    }));
  }

  function renderReview(result: HistoryReview, fromPoll: boolean): void {
    items.replaceChildren();
    sectionsRoot?.replaceChildren();
    setProgress("");
    root.hidden = result.state === "not_applicable";

    const showContinue = result.state === "partial" && result.reviewVersion === 2 && result.canContinue !== false;
    if (continueButton) continueButton.hidden = !showContinue || root.hidden;

    if (result.state === "pending") {
      readOnly = true;
      action.hidden = root.hidden;
      action.textContent = "Проверить готовность разбора";
      if ("reviewVersion" in result && result.reviewVersion === 2) {
        const stage = stageLabels[result.processingStage] ?? "Обработка";
        const workerNote = result.workerOnline
          ? (result.modelReady ? "Воркер и модель готовы." : `Воркер в сети (статус модели: ${result.modelStatus}).`)
          : "Воркер разбора сейчас недоступен — задача продолжит выполнение после восстановления.";
        status.textContent = `Разбор готовится · ${stage}. ${workerNote}`;
        setProgress(
          `Чанки: ${result.progress.completedChunks}/${result.progress.plannedChunks} · События: ${result.progress.coveredEvents}/${result.progress.totalEligibleEvents}`,
        );
      } else {
        status.textContent = statusText.pending;
      }
      if (!fromPoll) pollCount = 0;
      schedulePoll();
      return;
    }

    stopPolling();
    pollCount = 0;

    if (result.state === "worker_unavailable") {
      readOnly = false;
      action.hidden = root.hidden;
      action.textContent = "Повторить запрос разбора";
      status.textContent = "Воркер разбора сейчас не в сети. Попробуйте позже — задача не была поставлена в очередь.";
      return;
    }

    if (result.state === "rate_limited") {
      readOnly = true;
      action.hidden = root.hidden;
      action.textContent = "Проверить статус разбора";
      status.textContent = `Слишком много запросов на разбор. Повторите через ${Math.max(1, Math.ceil(result.retryAfterSeconds))} с.`;
      return;
    }

    if (result.state !== "ready" && result.state !== "partial") {
      readOnly = false;
      action.hidden = result.state === "unavailable" || root.hidden;
      status.textContent = statusText[result.state];
      if (result.state === "failed" && "progress" in result && result.progress) {
        setProgress(
          `Чанки: ${result.progress.completedChunks}/${result.progress.plannedChunks} · События: ${result.progress.coveredEvents}/${result.progress.totalEligibleEvents}`
          + (result.failureCode ? ` · Код: ${result.failureCode}` : ""),
        );
      }
      action.textContent = result.state === "failed" ? "Повторить разбор"
        : result.state === "outdated" ? "Обновить разбор"
          : "Сделать разбор";
      return;
    }

    readOnly = false;
    if (result.reviewVersion === 1) {
      action.hidden = root.hidden;
      action.textContent = "Обновить до полного разбора v2";
      const { coverage } = result;
      status.textContent = [
        "Устаревший частичный разбор (v1).",
        `Событий в разборе: ${coverage.includedEvents}.`,
        coverage.truncated ? `В историю сохранено не менее ${coverage.storedEventsAtLeast}; использована только часть.` : "",
        "Полнота доставки событий не подтверждена.",
        !result.items.length ? "Нет наблюдений с подтверждённым основанием." : "",
      ].filter(Boolean).join(" ");
      renderFindings(result);
      return;
    }

    // Review v2 ready or partial.
    action.hidden = result.state === "ready" || result.state === "partial" || showContinue || root.hidden;
    action.textContent = "Повторить разбор";
    const { coverage } = result;
    const hasAnyFindings = result.items.length > 0
      || (result.questionCoverage?.length ?? 0) > 0
      || (result.observedGaps?.length ?? 0) > 0
      || (result.practiceTopics?.length ?? 0) > 0;
    status.textContent = [
      result.state === "partial"
        ? (showContinue
          ? "Частичный разбор v2 (достигнут лимит чанков — можно продолжить)."
          : "Частичный разбор v2 (достигнут максимальный лимит чанков).")
        : "Полный разбор v2 готов.",
      `События: ${coverage.coveredEvents}/${coverage.totalEligibleEvents}.`,
      `Чанки: ${coverage.completedChunks}/${coverage.plannedChunks}.`,
      coverage.excludedEvents ? `Исключено служебных/пустых: ${coverage.excludedEvents}.` : "",
      "Полнота доставки событий не подтверждена.",
      !hasAnyFindings ? "Нет наблюдений с подтверждённым основанием." : "",
    ].filter(Boolean).join(" ");
    setProgress(`Охват: ${coverage.completedChunks}/${coverage.plannedChunks} чанков · ${coverage.coveredEvents}/${coverage.totalEligibleEvents} событий`);
    renderFindings(result);
  }

  async function load(mode: "read" | "request" | "continue", fromPoll = false): Promise<void> {
    if (!isActive()) return;
    if (loading) {
      if (mode === "read") refreshQueued = true;
      return;
    }
    if (mode !== "read") stopPolling();
    sequence++;
    loading = true;
    closeSource();
    const hadFocus = document.activeElement === action || (continueButton !== null && document.activeElement === continueButton);
    action.disabled = true;
    if (continueButton) continueButton.disabled = true;
    let nextMode: "read" | "request" | "continue" = mode;
    let pollFlag = fromPoll;
    try {
      do {
        refreshQueued = false;
        try {
          const result = nextMode === "continue"
            ? await (api.continueReview ? api.continueReview() : api.request())
            : nextMode === "request"
              ? await api.request()
              : await api.read();
          if (isActive() && !refreshQueued) renderReview(result, pollFlag);
        } catch (error) {
          if (!isActive() || refreshQueued) continue;
          stopPolling();
          items.replaceChildren();
          sectionsRoot?.replaceChildren();
          setProgress("");
          if (continueButton) continueButton.hidden = true;
          root.hidden = api.isNotFound(error);
          status.textContent = "Не удалось загрузить разбор.";
          action.hidden = root.hidden;
          action.textContent = "Обновить разбор";
          readOnly = true;
        } finally {
          // A timeline refresh may have observed a newer revision. Never repeat a POST.
          nextMode = "read";
          pollFlag = false;
        }
      } while (refreshQueued && isActive());
    } finally {
      loading = false;
      action.disabled = false;
      if (continueButton) continueButton.disabled = false;
      if (hadFocus && !root.hidden && isActive() && document.activeElement === document.body) {
        (action.hidden ? (continueButton && !continueButton.hidden ? continueButton : title) : action).focus();
      }
    }
  }

  action.onclick = () => void load(readOnly ? "read" : "request");
  if (continueButton) continueButton.onclick = () => void load("continue");

  const handle = (() => load("read")) as ReviewHandle;
  handle.dispose = () => {
    disposed = true;
    sequence++;
    stopPolling();
  };
  return handle;
}
