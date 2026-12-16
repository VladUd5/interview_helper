const guidePreferenceKey = "replika.focus.guide.v2";
let dismissedForRun = false;

function wasDismissed(): boolean {
  try { return dismissedForRun || localStorage.getItem(guidePreferenceKey) === "true"; }
  catch { return dismissedForRun; }
}

function rememberDismissal(): void {
  dismissedForRun = true;
  try { localStorage.setItem(guidePreferenceKey, "true"); }
  catch { /* Keep non-sensitive preference in memory when storage is unavailable. */ }
}

interface TourStep {
  selectors: string[];
  title: string;
  body: string;
  badge: string;
}

function buildSteps(shortcuts: string[]): TourStep[] {
  const shortcutHint = shortcuts.length
    ? ` Активные сочетания: ${shortcuts.join(" · ")}.`
    : " Сочетание сквозных кликов: Ctrl+Shift+X.";
  return [
    {
      selectors: [".focus-meeting-actions", "#context-picker-row", ".focus-heading"],
      badge: "Старт",
      title: "Контекст и запуск встречи",
      body: "Выберите нужный контекст (резюме, вакансия, заметки) и нажмите «Начать встречу». Подтвердите разрешённое использование. Звуковые каналы включаются только по отдельному действию.",
    },
    {
      selectors: ["#audio-controls", "#auto", ".focus-toolbar"],
      badge: "Звук и автоответ",
      title: "Микрофон, системный звук и автоответы",
      body: "Микрофон слышит вас, а «Системный звук» — собеседника. Кнопка с молнией включает автоответы на вопросы собеседника без дополнительных нейросетей.",
    },
    {
      selectors: [".protection-indicator"],
      badge: "Приватность",
      title: "Защита от захвата экрана",
      body: "«Сокрытие» означает, что система подтвердила поддерживаемый режим защиты окна. Это не гарантия против всех способов захвата. В видимом режиме окно может попасть в запись или демонстрацию.",
    },
    {
      selectors: ["#open-settings"],
      badge: "Настройки",
      title: "Модели, оформление и сквозные клики",
      body: `В настройках выбираются модели ответов, прозрачность фона, размер текста и сквозные клики.${shortcutHint}`,
    },
    {
      selectors: ["#window-actions"],
      badge: "Окно",
      title: "Меню действий окна",
      body: "Здесь можно развернуть окно, завершить текущую встречу или закрыть приложение.",
    },
    {
      selectors: [".focus-footer", "#turn", ".focus-scroll"],
      badge: "Ответы",
      title: "Живые ответы и ручной запрос",
      body: "Задавайте вопросы текстом или по снимку экрана — ответы приходят по словам в реальном времени и сохраняются в «Истории».",
    },
  ];
}

function findVisibleTarget(selectors: string[]): HTMLElement | null {
  for (const selector of selectors) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el || el.hidden) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 4 && rect.height > 4) return el;
  }
  return null;
}

let activeGuideCleanup: (() => void) | undefined;
let activeGuideAutoOpen: (() => void) | undefined;

export function closeActiveFocusGuide(): void {
  activeGuideCleanup?.();
  activeGuideCleanup = undefined;
  activeGuideAutoOpen = undefined;
}

export function maybeAutoOpenFocusGuide(): void {
  activeGuideAutoOpen?.();
}

/** Interactive first-run spotlight tour + replay from Settings. */
export function bindFocusGuide(
  offer: HTMLElement,
  replay: HTMLElement,
  getShortcuts: () => string[],
  returnFocus: () => HTMLElement,
): void {
  closeActiveFocusGuide();
  offer.classList.add("focus-guide-offer");
  offer.innerHTML = `
    <p>Короткий интерактивный гид по «Фокусу»</p>
    <div class="row">
      <button id="open-focus-guide" class="primary" type="button">Показать подсказки</button>
      <button id="skip-focus-guide" class="quiet" type="button">Пропустить</button>
    </div>`;
  offer.hidden = wasDismissed();

  const existing = document.getElementById("focus-guide-overlay");
  existing?.remove();

  const overlay = document.createElement("div");
  overlay.id = "focus-guide-overlay";
  overlay.className = "focus-guide-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "guide-step-title");
  overlay.hidden = true;
  overlay.innerHTML = `
    <div class="guide-spotlight-backdrop" aria-hidden="true"></div>
    <div class="guide-spotlight-ring" aria-hidden="true"></div>
    <div class="guide-spotlight-card">
      <div class="guide-card-top">
        <span id="guide-step-badge" class="guide-step-badge"></span>
        <span id="guide-step-counter" class="guide-step-counter"></span>
      </div>
      <h2 id="guide-step-title"></h2>
      <p id="guide-step-body"></p>
      <div class="guide-progress" aria-hidden="true"><i id="guide-progress-fill"></i></div>
      <div class="guide-card-actions">
        <button id="guide-skip" class="quiet" type="button">Пропустить</button>
        <div class="guide-card-nav">
          <button id="guide-prev" class="quiet" type="button">Назад</button>
          <button id="guide-next" class="primary" type="button">Далее</button>
        </div>
      </div>
    </div>`;
  document.body.append(overlay);

  const ring = overlay.querySelector<HTMLElement>(".guide-spotlight-ring")!;
  const backdrop = overlay.querySelector<HTMLElement>(".guide-spotlight-backdrop")!;
  const card = overlay.querySelector<HTMLElement>(".guide-spotlight-card")!;
  const badgeEl = overlay.querySelector<HTMLElement>("#guide-step-badge")!;
  const counterEl = overlay.querySelector<HTMLElement>("#guide-step-counter")!;
  const titleEl = overlay.querySelector<HTMLElement>("#guide-step-title")!;
  const bodyEl = overlay.querySelector<HTMLElement>("#guide-step-body")!;
  const progressFill = overlay.querySelector<HTMLElement>("#guide-progress-fill")!;
  const prevBtn = overlay.querySelector<HTMLButtonElement>("#guide-prev")!;
  const nextBtn = overlay.querySelector<HTMLButtonElement>("#guide-next")!;
  const skipBtn = overlay.querySelector<HTMLButtonElement>("#guide-skip")!;

  let activeSteps: { step: TourStep; target: HTMLElement | null }[] = [];
  let index = 0;
  let openState = false;
  let opener: HTMLElement | undefined;

  function positionStep(): void {
    const current = activeSteps[index];
    if (!current) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const target = current.target?.isConnected ? current.target : findVisibleTarget(current.step.selectors);
    if (target) {
      const r = target.getBoundingClientRect();
      const pad = 6;
      const left = Math.max(4, r.left - pad);
      const top = Math.max(4, r.top - pad);
      const width = Math.min(vw - left - 4, r.width + pad * 2);
      const height = Math.min(vh - top - 4, r.height + pad * 2);
      ring.hidden = false;
      backdrop.hidden = true;
      ring.style.left = `${left}px`;
      ring.style.top = `${top}px`;
      ring.style.width = `${width}px`;
      ring.style.height = `${height}px`;

      const cardWidth = Math.min(340, vw - 24);
      card.style.width = `${cardWidth}px`;
      const cardRect = card.getBoundingClientRect();
      const cardHeight = cardRect.height || 185;
      const spaceBelow = vh - (top + height) - 12;
      const placeBelow = spaceBelow >= cardHeight || top < cardHeight + 12;
      const cardTop = placeBelow
        ? Math.min(vh - cardHeight - 12, top + height + 10)
        : Math.max(12, top - cardHeight - 10);
      const cardLeft = Math.max(12, Math.min(vw - cardWidth - 12, left));
      card.style.top = `${cardTop}px`;
      card.style.left = `${cardLeft}px`;
    } else {
      ring.hidden = true;
      backdrop.hidden = false;
      const cardWidth = Math.min(340, vw - 24);
      card.style.width = `${cardWidth}px`;
      card.style.left = `${Math.max(12, (vw - cardWidth) / 2)}px`;
      card.style.top = `${Math.max(24, (vh - 200) / 2)}px`;
    }
  }

  function renderStep(): void {
    const current = activeSteps[index];
    if (!current) { close(true); return; }
    badgeEl.textContent = current.step.badge;
    counterEl.textContent = `${index + 1} / ${activeSteps.length}`;
    titleEl.textContent = current.step.title;
    bodyEl.textContent = current.step.body;
    progressFill.style.width = `${Math.round(((index + 1) / activeSteps.length) * 100)}%`;
    prevBtn.hidden = index === 0;
    nextBtn.textContent = index === activeSteps.length - 1 ? "Готово" : "Далее";
    positionStep();
  }

  const onResize = () => { if (openState) positionStep(); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!openState) return;
    if (event.key === "Escape") { event.preventDefault(); close(true); }
    else if (event.key === "ArrowRight") { event.preventDefault(); advance(); }
    else if (event.key === "ArrowLeft" && index > 0) { event.preventDefault(); index--; renderStep(); }
  };

  function open(source?: HTMLElement): void {
    if (openState) return;
    // Close Settings dialog if replaying from Settings so the spotlight can highlight the main workspace.
    const settingsDialog = document.getElementById("focus-settings") as HTMLDialogElement | null;
    if (settingsDialog?.open) settingsDialog.close();
    opener = source;
    const steps = buildSteps(getShortcuts());
    const resolved = steps
      .map(step => ({ step, target: findVisibleTarget(step.selectors) }))
      .filter(item => item.target !== null);
    activeSteps = resolved.length ? resolved : steps.map(step => ({ step, target: null }));
    index = 0;
    openState = true;
    const shell = document.querySelector<HTMLElement>(".shell");
    if (shell) shell.inert = true;
    overlay.hidden = false;
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown, true);
    renderStep();
    nextBtn.focus();
  }

  function close(markDone: boolean): void {
    if (!openState && !markDone) return;
    openState = false;
    const shell = document.querySelector<HTMLElement>(".shell");
    if (shell) shell.inert = false;
    overlay.hidden = true;
    window.removeEventListener("resize", onResize);
    window.removeEventListener("keydown", onKeyDown, true);
    if (markDone) {
      rememberDismissal();
      offer.hidden = true;
    }
    const target = opener?.isConnected && opener.getClientRects().length > 0 ? opener : returnFocus();
    target?.focus();
  }

  function advance(): void {
    if (index < activeSteps.length - 1) { index++; renderStep(); }
    else close(true);
  }

  prevBtn.addEventListener("click", () => { if (index > 0) { index--; renderStep(); } });
  nextBtn.addEventListener("click", advance);
  skipBtn.addEventListener("click", () => close(true));
  offer.querySelector<HTMLElement>("#open-focus-guide")!.addEventListener("click", event => {
    open(event.currentTarget as HTMLElement);
  });
  offer.querySelector<HTMLElement>("#skip-focus-guide")!.addEventListener("click", () => close(true));
  replay.addEventListener("click", event => {
    event.preventDefault();
    open(replay);
  });

  let disposed = false;
  let autoTriggered = false;
  activeGuideCleanup = () => {
    disposed = true;
    openState = false;
    const shell = document.querySelector<HTMLElement>(".shell");
    if (shell) shell.inert = false;
    window.removeEventListener("resize", onResize);
    window.removeEventListener("keydown", onKeyDown, true);
    overlay.remove();
  };

  activeGuideAutoOpen = () => {
    if (autoTriggered || disposed || wasDismissed()) return;
    if (!offer.isConnected || offer.closest("[hidden]") || document.querySelector("dialog[open]")) return;
    autoTriggered = true;
    requestAnimationFrame(() => {
      if (!disposed && !wasDismissed() && offer.isConnected && !offer.closest("[hidden]") && !document.querySelector("dialog[open]")) {
        open();
      }
    });
  };
  activeGuideAutoOpen();
}
