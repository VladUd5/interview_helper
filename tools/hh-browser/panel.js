import { MAX_LETTER_LENGTH, matchesCampaign, parseCampaign, runCampaign } from './campaign.js';
import { campaignFromRecommendations, createBrowserAdapter, createLedger } from './browser.js';

const HH_PERMISSION = { origins: ['https://hh.ru/*'] };
const MAX_CONFIG_FILE_BYTES = 80_000;
export const MAX_HISTORY_ITEMS = 50;
export const OUTCOME_PREFIX = 'manual-review:';
export const OUTCOME_STATES = Object.freeze({
  OPENED: 'opened',
  PREPARED: 'prepared',
  MANUAL_SUBMITTED: 'manual_submitted',
  PLATFORM_CONFIRMED: 'platform_confirmed',
});

const labels = {
  match: 'Подходит',
  reserved: 'Есть запись о прежней попытке; проверьте отклики на HH',
  blocked: 'Не удалось проверить вакансию',
};
const endings = {
  blocked: 'Остановлено: проверьте вход на hh.ru и повторите поиск.',
  cancelled: 'Запуск остановлен.',
};
const fallbackReasons = {
  blocked: 'Предзаполнение остановлено (вход на hh.ru, проверка CAPTCHA, перенаправление или отзыв доступа). Продолжите вручную в открытой вкладке HH.',
  'resume-mismatch': 'На странице HH выбрано другое резюме. Предзаполнение остановлено; выберите нужное резюме и вставьте письмо вручную.',
  'resume-ambiguous': 'Не удалось однозначно определить резюме в профиле HH (найдены дубликаты или резюме отсутствует). Выберите резюме и вставьте письмо вручную.',
  'questions-required': 'Работодатель требует ответы на дополнительные вопросы. Выберите резюме и вставьте письмо вручную в открытой вкладке HH.',
  'letter-too-long': 'Поле письма на HH не вмещает текущую длину письма. Сократите текст или вставьте его вручную.',
};

export function extractResumeId(resumeUrl) {
  if (typeof resumeUrl !== 'string') return '';
  const match = resumeUrl.match(/^https:\/\/hh\.ru\/resume\/([A-Za-z0-9]{1,128})(?![\s\S])/);
  return match ? match[1] : '';
}

export function snapshotCurrentCampaign(currentCampaign, rawLetter) {
  if (!currentCampaign) throw new TypeError('Campaign is not loaded');
  if (typeof rawLetter !== 'string') throw new TypeError('Invalid campaign field letter');
  return parseCampaign({
    version: currentCampaign.version,
    companies: [...currentCampaign.companies],
    vacancyTerms: [...currentCampaign.vacancyTerms],
    resumeUrl: currentCampaign.resumeUrl,
    letter: rawLetter,
    limit: currentCampaign.limit,
  });
}

export function validateCoverLetter(rawLetter, currentCampaign) {
  if (currentCampaign) return snapshotCurrentCampaign(currentCampaign, rawLetter).letter;
  if (typeof rawLetter !== 'string' || rawLetter.length > MAX_LETTER_LENGTH) {
    throw new TypeError('Invalid campaign field letter');
  }
  return rawLetter;
}

export function deriveOutcomeState({ prepared = false, manual = false, confirmed = false } = {}) {
  if (confirmed === true) return OUTCOME_STATES.PLATFORM_CONFIRMED;
  if (manual === true) return OUTCOME_STATES.MANUAL_SUBMITTED;
  if (prepared === true) return OUTCOME_STATES.PREPARED;
  return OUTCOME_STATES.OPENED;
}

export function sanitizeStoredOutcome(key, entry) {
  if (!entry || typeof entry !== 'object' || !entry.vacancy || typeof entry.vacancy !== 'object') return null;
  const { id, title, company, url } = entry.vacancy;
  if (typeof id !== 'string' || !/^[0-9]{1,30}(?![\s\S])/.test(id)) return null;
  if (key !== OUTCOME_PREFIX + id) return null;
  const canonicalUrl = 'https://hh.ru/vacancy/' + id;
  if (url !== undefined && url !== canonicalUrl) return null;
  if (typeof title !== 'string' || !title || title.length > 500) return null;
  if (typeof company !== 'string' || !company || company.length > 500) return null;
  const confirmed = entry.confirmed === true && entry.receiptVerified !== false;
  const manual = entry.manual === true;
  const prepared = entry.prepared === true;
  const resumeId = typeof entry.resumeId === 'string' && /^[A-Za-z0-9]{1,128}(?![\s\S])/.test(entry.resumeId)
    ? entry.resumeId : undefined;
  const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
  return {
    vacancy: { id, title, company, url: canonicalUrl },
    ...(resumeId ? { resumeId } : {}),
    prepared,
    manual,
    confirmed,
    state: deriveOutcomeState({ prepared, manual, confirmed }),
    updatedAt,
  };
}

function outcomeStatusText({ state, manual }) {
  switch (state) {
    case OUTCOME_STATES.PLATFORM_CONFIRMED:
      return (manual ? 'Отмечено вами · ' : '') + 'HH подтвердил отклик';
    case OUTCOME_STATES.MANUAL_SUBMITTED:
      return 'Отмечено вами (вручную) · Отклик не подтверждён площадкой';
    case OUTCOME_STATES.PREPARED:
      return 'Форма подготовлена (без отправки) · Отклик не подтверждён площадкой';
    default:
      return 'Открыта для проверки · Отклик не подтверждён площадкой';
  }
}

export function initPanel(deps = {}) {
  const doc = deps.document ?? globalThis.document;
  const win = deps.window ?? globalThis.window;
  const extension = deps.chrome ?? globalThis.chrome;
  const getLocks = () => deps.locks ?? globalThis.navigator?.locks;
  const getClipboard = () => deps.clipboard ?? globalThis.navigator?.clipboard;

  const fileInput = doc.getElementById('campaign-file');
  const letterInput = doc.getElementById('cover-letter');
  letterInput.maxLength = MAX_LETTER_LENGTH;
  const letterMeta = doc.getElementById('letter-meta');
  const copyLetterButton = doc.getElementById('copy-letter');
  const resumeIdentity = doc.getElementById('resume-identity');
  const summary = doc.getElementById('summary');
  const readProfile = doc.getElementById('read-profile');
  const resumeChooser = doc.getElementById('resume-chooser');
  const resumeSelect = doc.getElementById('profile-resume');
  const recommendations = doc.getElementById('recommendations');
  const preview = doc.getElementById('preview');
  const start = doc.getElementById('start');
  const prepareButton = doc.getElementById('prepare');
  const stop = doc.getElementById('stop');
  const status = doc.getElementById('status');
  const handoffInstructions = doc.getElementById('handoff-instructions');
  const results = doc.getElementById('results');
  const vacanciesField = doc.getElementById('vacancies');
  const selection = doc.getElementById('selection');
  const historyLink = doc.getElementById('history');
  const rows = new Map();
  const manualHistory = doc.getElementById('manual-history');
  const manualHistorySection = doc.getElementById('manual-history-section');

  let profiles = [];
  let campaign;
  let resumeLabel = 'Из файла настроек';
  let suggestedVacancies;
  let selectedVacancy;
  let running;
  let openingVacancy = false;
  let historyLoad = 0;

  function formatResume(targetCampaign = campaign) {
    if (!targetCampaign) return '';
    const id = extractResumeId(targetCampaign.resumeUrl);
    return resumeLabel + (id ? ' (ID ' + id + ', ' + targetCampaign.resumeUrl + ')' : ' (' + targetCampaign.resumeUrl + ')');
  }

  function showHandoffNote(text = '') {
    if (!handoffInstructions) return;
    handoffInstructions.hidden = !text;
    handoffInstructions.textContent = text;
  }

  function updateLetterMeta() {
    if (!letterMeta) return;
    const len = letterInput.value.length;
    letterMeta.textContent = len > MAX_LETTER_LENGTH
      ? 'Длина письма: ' + len + ' / ' + MAX_LETTER_LENGTH + ' символов (превышен лимит).'
      : 'Длина письма: ' + len + ' / ' + MAX_LETTER_LENGTH + ' символов.';
  }

  function updateControls() {
    const busy = Boolean(running) || openingVacancy;
    const letterLength = letterInput.value.length;
    fileInput.disabled = busy;
    letterInput.disabled = busy;
    readProfile.disabled = resumeSelect.disabled = recommendations.disabled = busy;
    vacanciesField.disabled = busy;
    preview.disabled = !campaign || busy;
    start.disabled = !selectedVacancy || busy;
    if (prepareButton) prepareButton.disabled = !selectedVacancy || busy;
    if (copyLetterButton) copyLetterButton.disabled = busy || letterLength === 0;
    updateLetterMeta();
    if (resumeIdentity) {
      resumeIdentity.hidden = !campaign;
      resumeIdentity.textContent = campaign ? 'Резюме для отклика: ' + formatResume(campaign) : '';
    }
    selection.hidden = !selectedVacancy;
    selection.textContent = selectedVacancy
      ? 'Выбрана вакансия: ' + selectedVacancy.title + ' · ' + selectedVacancy.company
        + ' (№ ' + selectedVacancy.id + ')'
        + (campaign ? ' · Резюме: ' + formatResume(campaign) : '')
        + ' · Письмо: ' + (letterLength ? letterLength + ' симв.' : 'без письма')
      : '';
    stop.disabled = !running || running.signal.aborted;
    for (const button of manualHistory.querySelectorAll('button')) button.disabled = busy;
  }

  function clearSelection() {
    selectedVacancy = undefined;
    for (const radio of results.querySelectorAll('input[type="radio"]')) {
      radio.checked = false;
    }
  }

  function clearResults() {
    selectedVacancy = undefined;
    rows.clear();
    results.replaceChildren();
    vacanciesField.hidden = true;
  }

  function showSummary(resume = 'Из файла настроек') {
    resumeLabel = resume;
    summary.hidden = !campaign;
    if (!campaign) {
      summary.textContent = '';
      return;
    }
    summary.textContent = 'Резюме: ' + resume + ' (' + campaign.resumeUrl + '). Компании: ' + campaign.companies.join(', ') + '. Вакансии: '
      + campaign.vacancyTerms.join(', ') + '. До ' + campaign.limit + ' кандидатов.';
  }

  function useCampaign(settings, candidates, resume = 'Из файла настроек') {
    campaign = settings;
    suggestedVacancies = candidates;
    letterInput.value = settings?.letter ?? '';
    clearResults();
    showHandoffNote('');
    showSummary(resume);
  }

  fileInput.addEventListener('change', async () => {
    useCampaign();
    updateControls();
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      if (file.size > MAX_CONFIG_FILE_BYTES) throw new Error('File too large');
      const input = JSON.parse(await file.text());
      if (file !== fileInput.files?.[0]) return;
      useCampaign(parseCampaign(input));
      status.textContent = 'Настройки загружены.';
    } catch {
      if (file === fileInput.files?.[0]) status.textContent = 'Не удалось прочитать файл настроек из кабинета.';
    } finally {
      updateControls();
    }
  });

  letterInput.addEventListener('input', () => {
    updateControls();
  });

  function report({ id, title, company, status: state }, selectable = false) {
    let row = rows.get(id);
    if (!row) {
      row = doc.createElement('li');
      rows.set(id, row);
      results.append(row);
    }
    const link = doc.createElement('a');
    link.href = 'https://hh.ru/vacancy/' + id;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = title;
    row.replaceChildren(link, ' · ' + company + ' · № ' + id + ' — ' + labels[state]);
    vacanciesField.hidden = false;
    if (state === 'reserved') historyLink.hidden = false;
    if (selectable && state === 'match') {
      const radio = doc.createElement('input');
      radio.type = 'radio';
      radio.name = 'vacancy';
      radio.value = id;
      radio.setAttribute('aria-label', 'Выбрать: ' + title + ' · ' + company + ' · № ' + id);
      radio.addEventListener('change', () => {
        selectedVacancy = { id, title, company, url: link.href };
        updateControls();
      });
      const label = doc.createElement('label');
      label.append(radio, ' Выбрать');
      row.prepend(label, ' ');
    }
  }

  async function withLock(name, options, fn) {
    const locks = getLocks();
    if (locks?.request) {
      return options ? locks.request(name, options, fn) : locks.request(name, fn);
    }
    return fn({});
  }

  async function inBrowser(task, opening = 'Открываю подборку в Chrome.') {
    if (running || openingVacancy) return;
    const controller = new AbortController();
    running = controller;
    status.textContent = opening;
    updateControls();
    try {
      if (!await extension.permissions.request(HH_PERMISSION)) {
        status.textContent = 'Chrome не предоставил доступ к вкладке hh.ru.';
        return;
      }
      await withLock('hh-campaign', { ifAvailable: true }, async (lock) => {
        if (!lock) {
          status.textContent = 'Кампания уже открыта в другой вкладке помощника.';
          return;
        }
        controller.signal.throwIfAborted();
        const tab = await extension.tabs.create({ url: 'https://hh.ru/', active: false });
        if (!Number.isInteger(tab?.id)) throw new Error('Could not open tab');
        try {
          await task(createBrowserAdapter(tab.id, extension), controller.signal);
        } finally {
          await extension.tabs.remove(tab.id).catch(() => {});
        }
      });
    } catch {
      status.textContent = controller.signal.aborted ? endings.cancelled : endings.blocked;
    } finally {
      running = undefined;
      updateControls();
    }
  }

  async function displayPreview(adapter, signal) {
    const result = await runCampaign({
      campaign,
      adapter: suggestedVacancies ? { search: async () => suggestedVacancies } : adapter,
      ledger: createLedger(extension.storage.local),
      signal,
      onProgress: (item) => report(item, true),
      mode: 'manual-preview',
    });
    status.textContent = endings[result.reason] ?? (results.querySelector('input[type="radio"]')
      ? 'Выберите вакансию для ручной проверки.'
      : 'Новых подходящих вакансий нет. Попробуйте изменить фильтры.');
  }

  async function pruneHistoryOverflow() {
    if (typeof extension.storage.local.remove !== 'function') return;
    const all = await extension.storage.local.get(null);
    const entries = Object.entries(all)
      .map(([entryKey, value]) => ({ entryKey, sanitized: sanitizeStoredOutcome(entryKey, value) }))
      .filter((item) => item.sanitized !== null)
      .sort((a, b) => b.sanitized.updatedAt - a.sanitized.updatedAt);
    if (entries.length <= MAX_HISTORY_ITEMS) return;
    const staleKeys = entries.slice(MAX_HISTORY_ITEMS).map(({ entryKey }) => entryKey);
    await extension.storage.local.remove(staleKeys);
  }

  async function recordOutcome(vacancy, changes = {}) {
    if (!vacancy || typeof vacancy.id !== 'string' || !/^[0-9]{1,30}(?![\s\S])/.test(vacancy.id)) {
      throw new TypeError('Invalid vacancy outcome');
    }
    const key = OUTCOME_PREFIX + vacancy.id;
    const canonicalVacancy = {
      id: vacancy.id,
      title: vacancy.title,
      company: vacancy.company,
      url: 'https://hh.ru/vacancy/' + vacancy.id,
    };
    await withLock('hh-manual-history', undefined, async () => {
      const storedRaw = (await extension.storage.local.get(key))[key];
      const stored = sanitizeStoredOutcome(key, storedRaw);
      const nextPrepared = changes.prepared === true || stored?.prepared === true;
      const nextManual = typeof changes.manual === 'boolean' ? changes.manual : stored?.manual === true;
      // Platform confirmation can ONLY come from verified receipt checks.
      const nextConfirmed = (changes.confirmed === true && changes.receiptVerified === true)
        || stored?.confirmed === true;
      const nextResumeId = typeof changes.resumeId === 'string' && /^[A-Za-z0-9]{1,128}(?![\s\S])/.test(changes.resumeId)
        ? changes.resumeId : stored?.resumeId;
      const now = Date.now();
      const record = {
        vacancy: canonicalVacancy,
        ...(nextResumeId ? { resumeId: nextResumeId } : {}),
        state: deriveOutcomeState({ prepared: nextPrepared, manual: nextManual, confirmed: nextConfirmed }),
        prepared: nextPrepared,
        manual: nextManual,
        confirmed: nextConfirmed,
        ...(nextConfirmed ? { receiptVerified: true, confirmedAt: storedRaw?.confirmedAt ?? now } : {}),
        updatedAt: now,
      };
      await extension.storage.local.set({ [key]: record });
      await pruneHistoryOverflow();
    });
  }

  async function showManualHistory() {
    const load = ++historyLoad;
    const stored = await extension.storage.local.get(null);
    if (load !== historyLoad) return;
    const outcomes = Object.entries(stored)
      .map(([key, entry]) => sanitizeStoredOutcome(key, entry))
      .filter((entry) => entry !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    manualHistory.replaceChildren();
    manualHistorySection.hidden = !outcomes.length;
    for (const outcome of outcomes.slice(0, MAX_HISTORY_ITEMS)) {
      const { vacancy, manual, state } = outcome;
      const row = doc.createElement('li');
      row.dataset.outcomeState = state;
      const link = doc.createElement('a');
      link.href = 'https://hh.ru/vacancy/' + vacancy.id;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = vacancy.title;
      const mark = doc.createElement('button');
      mark.type = 'button';
      mark.textContent = manual ? 'Снять мою отметку' : 'Я откликнулся вручную';
      mark.onclick = async () => {
        mark.disabled = true;
        try {
          await recordOutcome(vacancy, { manual: !manual });
          await showManualHistory();
        } catch {
          status.textContent = 'Не удалось сохранить отметку. Повторите попытку.';
          updateControls();
        }
      };
      const verify = doc.createElement('button');
      verify.type = 'button';
      verify.textContent = 'Проверить на HH';
      verify.onclick = () => void inBrowser(async (adapter, signal) => {
        const found = await adapter.verifyReceipt({ ...vacancy, url: link.href }, signal);
        signal.throwIfAborted();
        if (found === true) await recordOutcome(vacancy, { confirmed: true, receiptVerified: true });
        await showManualHistory();
        status.textContent = found === true ? 'HH подтвердил отклик на эту вакансию.'
          : 'Подтверждение не найдено. Проверьте историю откликов на HH.';
        if (found !== true) historyLink.hidden = false;
      }, 'Проверяю отметку площадки. Ничего не отправляю.');
      row.append(
        link,
        ' · ' + vacancy.company + ' · № ' + vacancy.id + ' — ' + outcomeStatusText(outcome),
        ' ',
        mark,
        ' ',
        verify,
      );
      manualHistory.append(row);
    }
    updateControls();
  }

  async function copyLetter() {
    if (running || openingVacancy) return false;
    let text;
    try {
      text = validateCoverLetter(letterInput.value, campaign);
    } catch {
      status.textContent = 'Сопроводительное письмо превышает допустимую длину (до ' + MAX_LETTER_LENGTH + ' символов).';
      updateControls();
      return false;
    }
    if (!text.length) {
      status.textContent = 'Нет текста сопроводительного письма для копирования.';
      updateControls();
      return false;
    }
    try {
      const clipboard = getClipboard();
      if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('Clipboard unavailable');
      await clipboard.writeText(text);
      status.textContent = 'Сопроводительное письмо скопировано в буфер обмена (' + text.length + ' симв.).';
      return true;
    } catch {
      status.textContent = 'Не удалось скопировать письмо автоматически. Выделите текст в поле и скопируйте его вручную.';
      return false;
    }
  }

  async function openSelected() {
    const vacancy = selectedVacancy;
    if (!campaign || !vacancy || running || openingVacancy) return;
    let snap;
    try {
      snap = snapshotCurrentCampaign(campaign, letterInput.value);
    } catch {
      status.textContent = 'Сопроводительное письмо превышает допустимую длину (до ' + MAX_LETTER_LENGTH + ' символов) или настройки некорректны.';
      updateControls();
      return;
    }
    if (!matchesCampaign(snap, vacancy)) {
      status.textContent = 'Выбранная вакансия не соответствует текущим фильтрам кампании.';
      updateControls();
      return;
    }
    openingVacancy = true;
    updateControls();
    let opened = false;
    try {
      await withLock('hh-handoff', { ifAvailable: true }, async (lock) => {
        if (!lock) {
          status.textContent = 'Открытие вакансии уже выполняется.';
          return;
        }
        await extension.tabs.create({ url: vacancy.url, active: true });
        opened = true;
        campaign = snap;
        clearSelection();
        status.textContent = 'Вакансия открыта. Проверьте резюме и письмо и отправьте отклик сами на HH.';
        showHandoffNote('Резюме для выбора на HH: ' + formatResume(snap) + '. '
          + (snap.letter.length
            ? 'Актуальное письмо (' + snap.letter.length + ' симв.) готово — нажмите «Скопировать письмо» и вставьте его на HH.'
            : 'Сопроводительное письмо не задано.'));
        await recordOutcome(vacancy, { resumeId: extractResumeId(snap.resumeUrl) });
        await showManualHistory();
      });
    } catch {
      status.textContent = opened
        ? 'Вакансия открыта, но локальная запись не сохранена.'
        : 'Не удалось открыть вакансию. Повторите попытку.';
    } finally {
      openingVacancy = false;
      updateControls();
    }
  }

  async function prepareSelected() {
    const vacancy = selectedVacancy;
    if (!campaign || !vacancy || running || openingVacancy) return;
    let snap;
    try {
      snap = snapshotCurrentCampaign(campaign, letterInput.value);
    } catch {
      status.textContent = 'Сопроводительное письмо превышает допустимую длину (до ' + MAX_LETTER_LENGTH + ' символов) или настройки некорректны.';
      updateControls();
      return;
    }
    if (!matchesCampaign(snap, vacancy)) {
      status.textContent = 'Выбранная вакансия не соответствует текущим фильтрам кампании.';
      updateControls();
      return;
    }
    const controller = new AbortController();
    running = controller;
    openingVacancy = true;
    status.textContent = 'Открываю вкладку HH для подготовки формы без отправки.';
    updateControls();
    let tabOpened = false;
    const resumeId = extractResumeId(snap.resumeUrl);
    const manualFallbackText = () => 'Вкладка HH оставлена открытой. Выберите резюме ' + formatResume(snap)
      + (snap.letter.length
        ? ', нажмите «Скопировать письмо» (' + snap.letter.length + ' симв.) и вставьте текст вручную.'
        : ' и отправьте отклик вручную на HH.');
    try {
      if (!await extension.permissions.request(HH_PERMISSION)) {
        status.textContent = 'Chrome не предоставил доступ к вкладке hh.ru.';
        showHandoffNote('Откройте вакансию кнопкой «Открыть вакансию на HH», выберите резюме ' + formatResume(snap)
          + (snap.letter.length ? ' и скопируйте письмо кнопкой «Скопировать письмо».' : ' и отправьте отклик вручную.'));
        return;
      }
      await withLock('hh-campaign', { ifAvailable: true }, async (lock) => {
        if (!lock) {
          status.textContent = 'Кампания уже открыта в другой вкладке помощника.';
          return;
        }
        controller.signal.throwIfAborted();
        const tab = await extension.tabs.create({ url: vacancy.url, active: true });
        if (!Number.isInteger(tab?.id)) throw new Error('Could not open tab');
        tabOpened = true;
        // User review tab MUST remain open on both success and fallback (never call tabs.remove).
        const adapter = createBrowserAdapter(tab.id, extension);
        const result = await adapter.prepare(vacancy, snap, controller.signal, { fillOnly: true });
        controller.signal.throwIfAborted();
        campaign = snap;
        const isPrepared = result?.status === 'prepared'
          && result.resumeVerified === true
          && (!snap.letter.length || result.letterFilled === true);
        if (isPrepared) {
          clearSelection();
          status.textContent = 'Форма подготовлена без отправки. Проверьте резюме и письмо в открытой вкладке HH и отправьте отклик сами.';
          showHandoffNote('Проверено резюме ' + formatResume(snap)
            + (snap.letter.length ? ' и заполнено актуальное письмо (' + snap.letter.length + ' симв.).' : ' (без письма).')
            + ' Отправка не выполнялась — подтвердите отклик вручную на HH.');
          await recordOutcome(vacancy, { prepared: true, resumeId });
          await showManualHistory();
          return;
        }
        if (result?.status !== 'blocked') {
          await extension.tabs.update(tab.id, { url: vacancy.url, active: true }).catch(() => {});
        }
        clearSelection();
        status.textContent = fallbackReasons[result?.status]
          ?? 'Не удалось безопасно предзаполнить форму (структура страницы HH изменилась). Вкладка вакансии оставлена открытой — скопируйте письмо и выберите резюме вручную.';
        showHandoffNote(manualFallbackText());
        await recordOutcome(vacancy, { resumeId });
        await showManualHistory();
      });
    } catch {
      if (controller.signal.aborted) {
        status.textContent = tabOpened
          ? 'Подготовка остановлена. Вкладка HH оставлена открытой для ручной проверки.'
          : endings.cancelled;
      } else {
        status.textContent = 'Не удалось безопасно предзаполнить форму (возможен отзыв доступа или изменение страницы HH). Продолжите вручную в открытой вкладке.';
        showHandoffNote(manualFallbackText());
        if (tabOpened) {
          clearSelection();
          await recordOutcome(vacancy, { resumeId }).catch(() => {});
          await showManualHistory().catch(() => {});
        }
      }
    } finally {
      running = undefined;
      openingVacancy = false;
      updateControls();
    }
  }

  readProfile.addEventListener('click', () => {
    void inBrowser(async (adapter, signal) => {
      if (suggestedVacancies) useCampaign();
      else clearResults();
      profiles = [];
      resumeSelect.replaceChildren();
      resumeChooser.hidden = recommendations.hidden = true;
      profiles = await adapter.resumes(signal);
      signal.throwIfAborted();
      for (const profile of profiles) {
        const option = doc.createElement('option');
        option.value = profile.id;
        option.textContent = profile.title;
        resumeSelect.append(option);
      }
      resumeChooser.hidden = recommendations.hidden = profiles.length === 0;
      status.textContent = profiles.length ? 'Выберите резюме.' : 'Нет готовых резюме с подборками на hh.ru.';
    });
  });

  resumeSelect.addEventListener('change', () => {
    if (!suggestedVacancies) return;
    useCampaign();
    status.textContent = 'Получите подборку для выбранного резюме.';
    updateControls();
  });

  recommendations.addEventListener('click', () => {
    const selected = profiles.find((profile) => profile.id === resumeSelect.value);
    if (!selected) return;
    void inBrowser(async (adapter, signal) => {
      fileInput.value = '';
      useCampaign();
      const vacancies = await adapter.recommendations(selected.id, signal);
      signal.throwIfAborted();
      const found = campaignFromRecommendations(selected.resumeUrl, vacancies);
      if (!found?.candidates.length) {
        status.textContent = 'Подходящие вакансии не найдены.';
        return;
      }
      useCampaign(found.campaign, found.candidates, selected.title);
      return displayPreview(adapter, signal);
    });
  });

  preview.addEventListener('click', () => {
    if (!campaign) return;
    void inBrowser(async (adapter, signal) => {
      clearResults();
      if (!suggestedVacancies) {
        const resumes = await adapter.resumes(signal);
        signal.throwIfAborted();
        const resume = resumes.find(({ resumeUrl }) => resumeUrl === campaign.resumeUrl);
        if (!resume) {
          status.textContent = 'Резюме из файла не найдено в текущем профиле HH.';
          return false;
        }
        showSummary(resume.title);
      }
      return displayPreview(adapter, signal);
    });
  });

  if (copyLetterButton) copyLetterButton.addEventListener('click', () => { void copyLetter(); });
  start.addEventListener('click', () => { void openSelected(); });
  if (prepareButton) prepareButton.addEventListener('click', () => { void prepareSelected(); });

  void showManualHistory().catch(() => {
    status.textContent = 'Не удалось загрузить локальную историю.';
  });

  stop.addEventListener('click', () => {
    running?.abort();
    updateControls();
  });

  const onPageHide = () => running?.abort();
  win?.addEventListener?.('pagehide', onPageHide);
  updateControls();

  return {
    copyLetter,
    openSelected,
    prepareSelected,
    showManualHistory,
    destroy() {
      running?.abort();
      win?.removeEventListener?.('pagehide', onPageHide);
    },
  };
}

if (typeof document !== 'undefined' && document.getElementById('campaign-file')) {
  initPanel();
}
