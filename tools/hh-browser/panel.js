import { MAX_LETTER_LENGTH, matchesCampaign, parseCampaign, runCampaign } from './campaign.js';
import { campaignFromRecommendations, createBrowserAdapter, createLedger } from './browser.js';

const HH_PERMISSION = { origins: ['https://hh.ru/*'] };
const MAX_CONFIG_FILE_BYTES = 80_000;
const labels = {
  match: 'Подходит',
  reserved: 'Есть запись о прежней попытке; проверьте отклики на HH',
  blocked: 'Не удалось проверить вакансию',
};
const endings = {
  blocked: 'Остановлено: проверьте вход на hh.ru и повторите поиск.',
  cancelled: 'Запуск остановлен.',
};
const OUTCOME_PREFIX = 'manual-review:';

const fileInput = document.getElementById('campaign-file');
const letterInput = document.getElementById('cover-letter');
letterInput.maxLength = MAX_LETTER_LENGTH;
const summary = document.getElementById('summary');
const readProfile = document.getElementById('read-profile');
const resumeChooser = document.getElementById('resume-chooser');
const resumeSelect = document.getElementById('profile-resume');
const recommendations = document.getElementById('recommendations');
const preview = document.getElementById('preview');
const start = document.getElementById('start');
const stop = document.getElementById('stop');
const status = document.getElementById('status');
const results = document.getElementById('results');
const vacanciesField = document.getElementById('vacancies');
const selection = document.getElementById('selection');
const historyLink = document.getElementById('history');
const rows = new Map();
const manualHistory = document.getElementById('manual-history');
const manualHistorySection = document.getElementById('manual-history-section');
let profiles = [];
let campaign;
let suggestedVacancies;
let selectedVacancy;
let running;
let openingVacancy = false;
let historyLoad = 0;

function updateControls() {
  const busy = Boolean(running) || openingVacancy;
  fileInput.disabled = busy;
  letterInput.disabled = busy;
  readProfile.disabled = resumeSelect.disabled = recommendations.disabled = busy;
  vacanciesField.disabled = busy;
  preview.disabled = !campaign || busy;
  start.disabled = !selectedVacancy || busy;
  selection.hidden = !selectedVacancy;
  selection.textContent = selectedVacancy ? 'Выбрана вакансия: ' + selectedVacancy.title
    + ' · ' + selectedVacancy.company + ' (№ ' + selectedVacancy.id + ')' : '';
  stop.disabled = !running || running.signal.aborted;
  for (const button of manualHistory.querySelectorAll('button')) button.disabled = busy;
}

function clearResults() {
  selectedVacancy = undefined;
  rows.clear();
  results.replaceChildren();
  vacanciesField.hidden = true;
}

function showSummary(resume = 'Из файла настроек') {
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

function report({ id, title, company, status: state }, selectable = false) {
  let row = rows.get(id);
  if (!row) {
    row = document.createElement('li');
    rows.set(id, row);
    results.append(row);
  }
  const link = document.createElement('a');
  link.href = 'https://hh.ru/vacancy/' + id;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = title;
  row.replaceChildren(link, ' · ' + company + ' · № ' + id + ' — ' + labels[state]);
  vacanciesField.hidden = false;
  if (state === 'reserved') historyLink.hidden = false;
  if (selectable && state === 'match') {
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'vacancy';
    radio.value = id;
    radio.setAttribute('aria-label', 'Выбрать: ' + title + ' · ' + company + ' · № ' + id);
    radio.addEventListener('change', () => {
      selectedVacancy = { id, title, company, url: link.href };
      updateControls();
    });
    const label = document.createElement('label');
    label.append(radio, ' Выбрать');
    row.prepend(label, ' ');
  }
}

async function inBrowser(task, opening = 'Открываю подборку в Chrome.') {
  if (running || openingVacancy) return;
  const controller = new AbortController();
  running = controller;
  status.textContent = opening;
  updateControls();
  try {
    if (!await chrome.permissions.request(HH_PERMISSION)) {
      status.textContent = 'Chrome не предоставил доступ к вкладке hh.ru.';
      return;
    }
    await navigator.locks.request('hh-campaign', { ifAvailable: true }, async (lock) => {
      if (!lock) {
        status.textContent = 'Кампания уже открыта в другой вкладке помощника.';
        return;
      }
      controller.signal.throwIfAborted();
      const tab = await chrome.tabs.create({ url: 'https://hh.ru/', active: false });
      if (!Number.isInteger(tab.id)) throw new Error('Could not open tab');
      try {
        await task(createBrowserAdapter(tab.id), controller.signal);
      } finally {
        await chrome.tabs.remove(tab.id).catch(() => {});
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
    ledger: createLedger(chrome.storage.local),
    signal,
    onProgress: (item) => report(item, true),
    mode: 'manual-preview',
  });
  status.textContent = endings[result.reason] ?? (results.querySelector('input[type="radio"]')
    ? 'Выберите вакансию для ручной проверки.'
    : 'Новых подходящих вакансий нет. Попробуйте изменить фильтры.');
}

async function recordOutcome(vacancy, changes = {}) {
  const key = OUTCOME_PREFIX + vacancy.id;
  await navigator.locks.request(key, async () => {
    const stored = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({
      [key]: { vacancy, manual: stored?.manual === true, confirmed: stored?.confirmed === true,
        ...changes, updatedAt: Date.now() },
    });
  });
}

async function showManualHistory() {
  const load = ++historyLoad;
  const stored = await chrome.storage.local.get(null);
  if (load !== historyLoad) return;
  const outcomes = Object.entries(stored)
    .filter(([key, entry]) => entry?.vacancy && /^[0-9]{1,30}$/.test(entry.vacancy.id)
      && key === OUTCOME_PREFIX + entry.vacancy.id)
    .map(([, entry]) => entry)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  manualHistory.replaceChildren();
  manualHistorySection.hidden = !outcomes.length;
  for (const { vacancy, manual, confirmed } of outcomes.slice(0, 50)) {
    const row = document.createElement('li');
    const link = document.createElement('a');
    link.href = 'https://hh.ru/vacancy/' + vacancy.id;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = vacancy.title;
    const mark = document.createElement('button');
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
    const verify = document.createElement('button');
    verify.textContent = 'Проверить на HH';
    verify.onclick = () => void inBrowser(async (adapter, signal) => {
      const found = await adapter.verifyReceipt({ ...vacancy, url: link.href }, signal);
      signal.throwIfAborted();
      if (found) await recordOutcome(vacancy, { confirmed: true });
      await showManualHistory();
      status.textContent = found ? 'HH подтвердил отклик на эту вакансию.'
        : 'Подтверждение не найдено. Проверьте историю откликов на HH.';
      if (!found) historyLink.hidden = false;
    }, 'Проверяю отметку площадки. Ничего не отправляю.');
    row.append(link, ' · ' + vacancy.company + ' · № ' + vacancy.id + ' — '
      + (manual ? 'Отмечено вами · ' : '')
      + (confirmed ? 'HH подтвердил отклик' : 'Отклик не подтверждён площадкой'), ' ', mark, ' ', verify);
    manualHistory.append(row);
  }
  updateControls();
}

async function openSelected() {
  const vacancy = selectedVacancy;
  if (!campaign || !vacancy || running || openingVacancy || !matchesCampaign(campaign, vacancy)) return;
  openingVacancy = true;
  updateControls();
  try {
    await chrome.tabs.create({ url: vacancy.url, active: true });
    selectedVacancy = undefined;
    status.textContent = 'Вакансия открыта. Проверьте резюме и письмо и отправьте отклик сами на HH.';
    await recordOutcome(vacancy);
    await showManualHistory();
  } catch {
    status.textContent = selectedVacancy ? 'Не удалось открыть вакансию. Повторите попытку.'
      : 'Вакансия открыта, но локальная запись не сохранена.';
  } finally {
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
      const option = document.createElement('option');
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
start.addEventListener('click', () => { void openSelected(); });
void showManualHistory().catch(() => {
  status.textContent = 'Не удалось загрузить локальную историю.';
});
stop.addEventListener('click', () => {
  running?.abort();
  updateControls();
});
window.addEventListener('pagehide', () => running?.abort());
