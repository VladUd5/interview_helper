const guidePreferenceKey = "replika.focus.guide.v1";
let dismissedForRun = false;

function wasDismissed(): boolean {
  try { return dismissedForRun || localStorage.getItem(guidePreferenceKey) === "true"; }
  catch { return dismissedForRun; }
}

function rememberDismissal(): void {
  dismissedForRun = true;
  try { localStorage.setItem(guidePreferenceKey, "true"); }
  catch { /* Keep this non-sensitive preference in memory when storage is unavailable. */ }
}

/** A local demonstration only. The caller supplies labels of registered shortcuts. */
export function bindFocusGuide(
  offer: HTMLElement,
  replay: HTMLElement,
  getShortcuts: () => string[],
  returnFocus: () => HTMLElement,
): void {
  offer.classList.add("focus-guide-offer");
  offer.innerHTML = `
    <p>Короткий гайд по работе с «Фокусом»</p>
    <div class="row">
      <button id="open-focus-guide" type="button">Открыть гайд</button>
      <button id="skip-focus-guide" class="quiet" type="button">Пропустить</button>
    </div>`;
  offer.hidden = wasDismissed();

  const dialog = document.createElement("dialog");
  dialog.id = "focus-guide-dialog";
  dialog.className = "focus-guide-dialog";
  dialog.setAttribute("aria-labelledby", "focus-guide-title");
  dialog.setAttribute("aria-describedby", "focus-guide-description");
  dialog.innerHTML = `
    <header class="focus-guide-heading">
      <h2 id="focus-guide-title">Знакомство с «Фокусом»</h2>
      <button id="close-focus-guide" class="quiet" type="button">Закрыть</button>
    </header>
    <div class="focus-guide-body">
      <p id="focus-guide-description" class="muted">Учебный пример: встреча не создаётся, микрофон и захват экрана не включаются.</p>
      <section aria-labelledby="guide-signal-heading">
        <h3 id="guide-signal-heading">1. Различайте состояния звука</h3>
        <p>Переключите пример и сравните состояния. Это не проверка вашего устройства.</p>
        <div class="row" role="group" aria-label="Учебные состояния звука">
          <button id="guide-silence" type="button" aria-pressed="true">Тишина</button>
          <button id="guide-signal-toggle" type="button" aria-pressed="false">Показать пример сигнала</button>
          <button id="guide-source-lost" type="button" aria-pressed="false">Потеря источника</button>
        </div>
        <div class="focus-guide-signal" data-state="silence">
          <meter id="guide-signal-level" min="0" max="1" value="0" aria-label="Учебный уровень звука"></meter>
          <p id="guide-signal-status" role="status">Тишина — источник доступен, сигнала сейчас нет.</p>
        </div>
      </section>
      <section aria-labelledby="guide-answer-heading">
        <h3 id="guide-answer-heading">2. Найдите короткий и полный ответы</h3>
        <p class="focus-guide-question">Пример вопроса: «Как вы нашли причину задержки?»</p>
        <div class="focus-guide-answer">
          <h4>Короткий ответ</h4>
          <p>Сначала измерили время на каждом шаге, затем проверили самый медленный.</p>
        </div>
        <div class="focus-guide-answer">
          <h4>Полный ответ</h4>
          <p>Разделите путь запроса на этапы: сеть, обработка и обращение к данным. Сравните замеры обычного и медленного запроса. Проверьте гипотезу на самом долгом этапе и повторите замер после изменения.</p>
        </div>
        <p class="muted">Одна мысль для быстрого ответа — сверху, объяснение — сразу под ней. Ничего раскрывать не нужно.</p>
      </section>
      <section aria-labelledby="guide-shortcuts-heading">
        <h3 id="guide-shortcuts-heading">3. Подсказки сочетаний</h3>
        <ul id="guide-shortcuts"></ul>
        <p id="guide-shortcuts-empty" class="muted" hidden>Сейчас нет зарегистрированных сочетаний. Пользуйтесь кнопками интерфейса.</p>
        <p class="muted">Tab и Shift+Tab перемещают фокус, Enter или пробел нажимают кнопку. Esc закрывает гайд без завершения.</p>
      </section>
    </div>
    <footer class="focus-guide-actions row">
      <button id="complete-focus-guide" class="primary" type="button">Завершить гайд</button>
      <button id="skip-guide-dialog" class="quiet" type="button">Пропустить</button>
    </footer>`;
  // Keep replay available even when the first-run offer (or its slot) is hidden.
  (offer.closest(".focus") ?? offer.parentElement)?.append(dialog);

  const find = <T extends HTMLElement>(id: string) => dialog.querySelector<T>(`#${id}`)!;
  const signalButtons = ["guide-silence", "guide-signal-toggle", "guide-source-lost"];
  const signalStates = ["silence", "signal", "lost"];
  const signalLabels = [
    "Тишина — источник доступен, сигнала сейчас нет.",
    "Есть сигнал — учебный уровень звука показан на шкале.",
    "Источник потерян — это не тишина. Во встрече выберите другой источник звука.",
  ];
  function showSignal(index: number): void {
    signalButtons.forEach((id, current) => find(id).setAttribute("aria-pressed", String(index === current)));
    find<HTMLMeterElement>("guide-signal-level").value = index === 1 ? 0.65 : 0;
    find("guide-signal-status").textContent = signalLabels[index];
    dialog.querySelector<HTMLElement>(".focus-guide-signal")!.dataset.state = signalStates[index];
  }
  signalButtons.forEach((id, index) => find(id).addEventListener("click", () => showSignal(index)));

  let opener: HTMLElement | undefined;
  function open(source: HTMLElement): void {
    if (dialog.open) return;
    opener = source;
    showSignal(0);
    const shortcuts = getShortcuts();
    find("guide-shortcuts").replaceChildren(...shortcuts.map(label => {
      const item = document.createElement("li");
      item.textContent = label;
      return item;
    }));
    find("guide-shortcuts").hidden = shortcuts.length === 0;
    find("guide-shortcuts-empty").hidden = shortcuts.length !== 0;
    dialog.showModal();
    find("guide-signal-toggle").focus();
  }
  function dismiss(): void {
    rememberDismissal();
    offer.hidden = true;
    if (dialog.open) dialog.close();
    else returnFocus().focus();
  }
  dialog.addEventListener("close", () => {
    if (!dialog.isConnected) return;
    // A replay is stacked over Settings; return there without closing it.
    const target = opener?.isConnected && opener.getClientRects().length > 0 ? opener : returnFocus();
    target.focus();
  });
  find("close-focus-guide").addEventListener("click", () => dialog.close());
  find("complete-focus-guide").addEventListener("click", dismiss);
  find("skip-guide-dialog").addEventListener("click", dismiss);
  offer.querySelector<HTMLElement>("#open-focus-guide")!.addEventListener("click", event => {
    open(event.currentTarget as HTMLElement);
  });
  offer.querySelector("#skip-focus-guide")!.addEventListener("click", dismiss);
  replay.addEventListener("click", event => {
    event.preventDefault();
    open(replay);
  });
}
