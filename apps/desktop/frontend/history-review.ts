type Evidence = { eventId: string; quote: string };
type ReviewItem = { kind: "topic" | "observation" | "recommendation"; text: string; evidence: Evidence[] };
type ReviewStatus = "not_applicable" | "unavailable" | "missing" | "pending" | "outdated" | "empty" | "failed";
export type HistoryReview = { state: ReviewStatus } | {
  state: "ready"; meetingId: string; reviewVersion: number;
  coverage: { includedEvents: number; storedEventsAtLeast: number; truncated: boolean };
  items: ReviewItem[];
};
export type ReviewSource = {
  id: string; meetingId: string; at: number; type: string; text?: string; lane?: string;
};

type ReviewApi = {
  read(): Promise<HistoryReview>;
  request(): Promise<HistoryReview>;
  source(eventId: string): Promise<{ event: ReviewSource }>;
  isCurrent(): boolean;
  isNotFound(error: unknown): boolean;
};

const statusText: Record<ReviewStatus, string> = {
  not_applicable: "",
  unavailable: "Разбор пока недоступен.",
  missing: "",
  pending: "Разбор готовится.",
  outdated: "Записи встречи изменились. Разбор нужно сделать заново.",
  empty: "Нет сохранённых реплик или ответов для разбора.",
  failed: "Не удалось подготовить разбор.",
};
const kinds: Record<ReviewItem["kind"], string> = {
  topic: "Тема", observation: "Наблюдение", recommendation: "Рекомендация",
};
const sourceTime = new Intl.DateTimeFormat("ru-RU", { timeStyle: "medium" });

export function mountHistoryReview(root: HTMLElement, meetingId: string, api: ReviewApi): () => Promise<void> {
  const title = root.querySelector<HTMLElement>("#review-title")!;
  const status = root.querySelector<HTMLElement>("#review-status")!;
  const action = root.querySelector<HTMLButtonElement>("#review-action")!;
  const content = root.querySelector<HTMLElement>("#review-content")!;
  const items = root.querySelector<HTMLOListElement>("#review-items")!;
  const sourcePanel = root.querySelector<HTMLElement>("#review-source")!;
  const sourceTitle = root.querySelector<HTMLElement>("#review-source-title")!;
  const sourceStatus = root.querySelector<HTMLElement>("#review-source-status")!;
  const sourceText = root.querySelector<HTMLElement>("#review-source-text")!;
  const sourceBack = root.querySelector<HTMLButtonElement>("#review-source-back")!;
  let sequence = 0;
  let loading = false;
  let refreshQueued = false;
  let readOnly = true;
  let origin: HTMLButtonElement | undefined;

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
    if (!api.isCurrent() || loading) return;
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
      if (request !== sequence || !api.isCurrent()) return;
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
      if (request !== sequence || !api.isCurrent()) return;
      sourceStatus.textContent = api.isNotFound(error) ? "Исходное событие больше недоступно. Обновите хронологию."
        : "Не удалось загрузить исходное событие.";
    }
  }

  function renderReview(result: HistoryReview): void {
    items.replaceChildren();
    root.hidden = result.state === "not_applicable";
    action.hidden = result.state === "ready" || result.state === "unavailable" || root.hidden;
    readOnly = result.state === "pending";
    if (result.state !== "ready") {
      status.textContent = statusText[result.state];
      action.textContent = readOnly ? "Проверить готовность разбора"
        : result.state === "failed" ? "Повторить разбор" : "Сделать разбор";
      return;
    }
    if (result.meetingId !== meetingId || result.reviewVersion !== 1) throw new Error("Unsupported review");
    const { coverage } = result;
    status.textContent = [
      `Событий в разборе: ${coverage.includedEvents}.`,
      coverage.truncated ? `В историю сохранено не менее ${coverage.storedEventsAtLeast}; использована только часть.` : "",
      "Полнота доставки событий не подтверждена.",
      !result.items.length ? "Нет наблюдений с подтверждённым основанием." : "",
    ].filter(Boolean).join(" ");
    for (const item of result.items) {
      const row = document.createElement("li");
      const category = document.createElement("strong");
      category.textContent = kinds[item.kind];
      const text = document.createElement("p");
      text.textContent = item.text;
      const references = document.createElement("ul");
      for (const reference of item.evidence) {
        const entry = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `«${reference.quote}»`;
        button.title = "Открыть исходное событие";
        button.onclick = () => void openSource(reference, button);
        entry.append(button);
        references.append(entry);
      }
      row.append(category, text, references);
      items.append(row);
    }
  }

  async function load(sendRequest: boolean): Promise<void> {
    if (!api.isCurrent()) return;
    if (loading) {
      if (!sendRequest) refreshQueued = true;
      return;
    }
    sequence++;
    loading = true;
    closeSource();
    const hadFocus = document.activeElement === action;
    action.disabled = true;
    try {
      do {
        refreshQueued = false;
        try {
          const result = await (sendRequest ? api.request() : api.read());
          if (api.isCurrent() && !refreshQueued) renderReview(result);
        } catch (error) {
          if (!api.isCurrent() || refreshQueued) continue;
          items.replaceChildren();
          root.hidden = api.isNotFound(error);
          status.textContent = "Не удалось загрузить разбор.";
          action.hidden = root.hidden;
          action.textContent = "Обновить разбор";
          readOnly = true;
        } finally {
          // A timeline refresh may have observed a newer revision. Never repeat the POST.
          sendRequest = false;
        }
      } while (refreshQueued && api.isCurrent());
    } finally {
      loading = false;
      action.disabled = false;
      if (hadFocus && !root.hidden && api.isCurrent() && document.activeElement === document.body) {
        (action.hidden ? title : action).focus();
      }
    }
  }

  action.onclick = () => void load(!readOnly);
  return () => load(false);
}
