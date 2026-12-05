import { MAX_LETTER_LENGTH, parseCampaign, runCampaign } from './campaign.js';
import { campaignFromRecommendations, createBrowserAdapter, createLedger } from './browser.js';

const HH_PERMISSION = { origins: ['https://hh.ru/*'] };
const MAX_CONFIG_FILE_BYTES = 80_000;
const labels = {
  match: 'Подходит',
  reserved: 'Не отправлено повторно: есть запись о предыдущей попытке',
  'form-unrecognized': 'Не отправлено: помощник не распознал форму отклика HH',
  'questions-required': 'Не отправлено: работодатель требует ответы на вопросы',
  blocked: 'Остановлено',
  review: 'Требуется проверка формы на hh.ru — не отправлено',
  'review-letter': 'Письмо заполнено, требуется проверить резюме на hh.ru — не отправлено',
  submitted: 'Площадка подтвердила отклик',
  unknown: 'Исход неизвестен — повтора не будет',
};
const endings = {
  finished: 'Подборка обработана.',
  limit: 'HH подтвердил отклик.',
  blocked: 'Остановлено: проверьте вход или вкладку hh.ru.',
  review: 'Форма оставлена открытой: проверьте резюме и письмо и отправьте отклик вручную.',
  'review-letter': 'Письмо заполнено в открытой форме. Проверьте резюме и отправьте отклик вручную.',
  unknown: 'Ответ не подтверждён. Проверьте отклики на hh.ru; помощник повторно не отправит.',
  cancelled: 'Запуск остановлен.',
};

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
let profiles = [];
let campaign;
let suggestedVacancies;
let selectedVacancy;
let running;

function updateControls() {
  fileInput.disabled = Boolean(running);
  letterInput.disabled = Boolean(running);
  readProfile.disabled = resumeSelect.disabled = recommendations.disabled = Boolean(running);
  vacanciesField.disabled = Boolean(running);
  preview.disabled = !campaign || Boolean(running);
  start.disabled = !selectedVacancy || Boolean(running);
  selection.hidden = !selectedVacancy;
  selection.textContent = selectedVacancy ? 'Выбрана вакансия: ' + selectedVacancy.title
    + ' · ' + selectedVacancy.company + ' (№ ' + selectedVacancy.id + ')' : '';
  stop.disabled = !running || running.signal.aborted;
}

function clearResults() {
  selectedVacancy = undefined;
  rows.clear();
  results.replaceChildren();
  vacanciesField.hidden = true;
}

function showSummary(resume) {
  summary.hidden = !campaign;
  if (!campaign) {
    summary.textContent = '';
    return;
  }
  summary.textContent = 'Резюме: ' + resume + '. Компании: ' + campaign.companies.join(', ') + '. Вакансии: '
    + campaign.vacancyTerms.join(', ') + '.';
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
  if (running) return;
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
      let keepTab = false;
      try {
        keepTab = await task(createBrowserAdapter(tab.id), controller.signal) === true;
      } finally {
        if (!keepTab) await chrome.tabs.remove(tab.id).catch(() => {});
      }
    });
  } catch {
    status.textContent = controller.signal.aborted ? endings.cancelled : endings.blocked;
  } finally {
    running = undefined;
    updateControls();
  }
}

function run({ settings, candidates, adapter, signal, mode }) {
  return runCampaign({
    campaign: settings,
    adapter: candidates ? { ...adapter, search: async () => candidates } : adapter,
    ledger: createLedger(chrome.storage.local),
    signal,
    onProgress: (result) => report(result, mode === 'preview'),
    mode,
  });
}

async function displayPreview(adapter, signal) {
  const result = await run({ settings: campaign, candidates: suggestedVacancies, adapter, signal, mode: 'preview' });
  status.textContent = endings[result.reason];
  if (result.reason === 'finished') {
    status.textContent = results.querySelector('input[type="radio"]')
      ? 'Выберите одну вакансию.'
      : 'Нет вакансий, доступных для отправки.';
  }
  return result.reason === 'blocked';
}

function submitSelected() {
  if (!campaign || !selectedVacancy || running) return;
  const vacancy = selectedVacancy;
  const letter = letterInput.value;
  const settings = { ...campaign, letter: letter.trim() ? letter : '', limit: 1 };
  return inBrowser(async (adapter, signal) => {
    selectedVacancy = undefined;
    historyLink.hidden = true;
    const result = await run({ settings, candidates: [vacancy], adapter, signal, mode: 'submit' });
    status.textContent = result.reason === 'finished'
      ? 'Отклик не отправлен. Причина указана напротив вакансии.' : endings[result.reason];
    if (result.reason === 'unknown') historyLink.hidden = false;
    return ['unknown', 'blocked', 'review', 'review-letter'].includes(result.reason);
  }, 'Открываю форму выбранной вакансии.');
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
start.addEventListener('click', () => { void submitSelected(); });
stop.addEventListener('click', () => {
  running?.abort();
  updateControls();
});
window.addEventListener('pagehide', () => running?.abort());
