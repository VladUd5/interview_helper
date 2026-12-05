// Served as a separate same-origin asset so the page can forbid inline scripts.
export const browserScript = String.raw`
'use strict';
const byId = (id) => document.getElementById(id);
const historyList = byId('meetings');
const eventsList = byId('events');
const date = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
let email = '';
let cursor = null;
let pending = false;

function notice(message = '', retry = null) {
  byId('notice').textContent = message;
  byId('retry').hidden = !retry;
  byId('retry').onclick = retry ? () => run(retry) : null;
}

function view(name) {
  for (const id of ['login', 'history', 'detail', 'settings', 'documents', 'applications']) byId(id).hidden = id !== name;
}

function signedOut(message) {
  byId('logout').hidden = true;
  byId('identity').textContent = '';
  historyList.replaceChildren();
  eventsList.replaceChildren();
  byId('meeting-title').textContent = '';
  byId('meeting-date').textContent = '';
  byId('code').value = '';
  byId('context-form').reset();
  byId('model-forms').replaceChildren();
  byId('upload-form').reset();
  byId('search-form').reset();
  for (const id of ['document-list', 'search-results', 'review-status', 'review-questions']) byId(id).replaceChildren();
  cursor = null;
  resetApplications();
  view('login');
  notice(message);
}

async function api(path, method = 'GET', body, extraHeaders = {}) {
  const headers = method === 'GET' ? {} : { 'X-Cabinet-Request': '1', ...extraHeaders };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/cabinet/api' + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const error = new Error(result.message || 'Не удалось выполнить запрос');
    error.status = response.status;
    error.code = result.error;
    throw error;
  }
  return response.json();
}

async function run(action, button) {
  if (pending) return;
  pending = true;
  if (button) button.disabled = true;
  notice();
  try {
    await action();
  } catch (error) {
    if (error.status === 401) signedOut('Сессия закончилась. Войдите снова.');
    else if (error.status === 404) notice('Запись не найдена или недоступна.');
    else if ([400, 403, 409].includes(error.status)) notice(error.message);
    else notice('Не удалось загрузить данные. Попробуйте снова.', action);
  } finally {
    pending = false;
    if (button) button.disabled = false;
  }
}

async function loadHistory(reset) {
  if (reset) {
    historyList.replaceChildren();
    eventsList.replaceChildren();
    cursor = null;
    byId('more').hidden = true;
    byId('empty').hidden = true;
    view('history');
  }
  const page = await api('/meetings' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  for (const meeting of page.meetings) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    const status = reviewLabels[meeting.reviewStatus];
    button.textContent = (meeting.title || 'Встреча без названия') + ' · ' + date.format(new Date(meeting.startedAt)) + (status ? ' · ' + status : '');
    button.onclick = () => run(() => loadDetail(meeting.id), button);
    row.append(button);
    historyList.append(row);
  }
  cursor = page.nextCursor;
  byId('more').hidden = !cursor;
  byId('empty').hidden = historyList.childElementCount > 0;
}

const eventLabels = { utterance: 'Реплика', request: 'Запрос', answer: 'Ответ', service: 'Событие встречи' };
const reviewLabels = { pending: 'Разбор готовится', ready: 'Тестовый разбор готов', failed: 'Разбор не удался' };
async function loadDetail(id) {
  const { meeting, events, review } = await api('/meetings/' + encodeURIComponent(id));
  byId('meeting-title').textContent = meeting.title || 'Встреча без названия';
  byId('meeting-date').textContent = date.format(new Date(meeting.startedAt)) +
    (meeting.state === 'closed' ? ' · Завершена' : ' · Идёт');
  const status = reviewLabels[meeting.reviewStatus];
  byId('review').hidden = !status;
  byId('review-status').textContent = review ? 'Тестовый разбор. ' + review.summary : status || '';
  byId('review-questions').replaceChildren(...(review?.questions || []).map(({ question, answer }) => {
    const item = document.createElement('li');
    item.textContent = question + '\n' + (answer ?? 'Нет завершённого ответа');
    item.className = 'event-text';
    return item;
  }));
  const rows = events.map((event) => {
    const row = document.createElement('li');
    const label = document.createElement('strong');
    label.textContent = (eventLabels[event.type] || 'Событие') + ' · ' + date.format(new Date(event.at));
    row.append(label);
    if (typeof event.text === 'string' && event.text) {
      const text = document.createElement('p');
      text.className = 'event-text';
      text.textContent = event.text;
      row.append(text);
    }
    return row;
  });
  eventsList.replaceChildren(...rows);
  byId('no-events').hidden = rows.length > 0;
  view('detail');
  byId('back').focus();
}

function emailStep() {
  byId('email-form').hidden = false;
  byId('code-form').hidden = true;
  byId('code').value = '';
}

byId('email-form').onsubmit = (event) => {
  event.preventDefault();
  const address = byId('email').value.trim();
  run(async () => {
    try { await api('/auth/start', 'POST', { email: address }); }
    catch (error) { if (error.code !== 'code_already_sent') throw error; }
    email = address;
    byId('destination').textContent = 'Код для ' + email;
    byId('email-form').hidden = true;
    byId('code-form').hidden = false;
    byId('code').focus();
  }, event.submitter);
};

function showProfile(user) {
  byId('identity').textContent = user.email;
  byId('logout').hidden = false;
  emailStep();
}

byId('code-form').onsubmit = (event) => {
  event.preventDefault();
  const code = byId('code').value;
  run(async () => {
    const { user } = await api('/auth/confirm', 'POST', { email, code });
    showProfile(user);
    await runHistory();
  }, event.submitter);
};

async function runHistory() {
  try { await loadHistory(true); }
  catch (error) {
    if (error.status === 401) throw error;
    notice('Не удалось загрузить историю. Попробуйте снова.', () => loadHistory(true));
  }
}

byId('change-email').onclick = () => { emailStep(); notice(); byId('email').focus(); };
byId('more').onclick = () => run(() => loadHistory(false), byId('more'));
byId('back').onclick = () => { view('history'); notice(); };
byId('settings-back').onclick = () => { view('history'); notice(); };

const modelLabels = { speech: 'Распознавание речи', text: 'Текстовые ответы', vision: 'Ответы по скриншотам' };
async function loadSettings() {
  const { context, choices, models } = await api('/settings');
  byId('context-text').value = context.text;
  byId('context-terms').value = context.terms.join('\n');
  const forms = Object.entries(modelLabels).map(([kind, title]) => {
    const form = document.createElement('form');
    const label = document.createElement('label');
    const select = document.createElement('select');
    const button = document.createElement('button');
    select.id = 'model-' + kind;
    label.htmlFor = select.id;
    label.textContent = title;
    const options = models.filter((model) => model.kind === kind);
    const available = options.some((model) => model.key === choices[kind]);
    select.add(new Option(choices[kind] && !available ? 'Выбранная модель недоступна, используется модель по умолчанию' : 'Используется модель по умолчанию', ''));
    select.options[0].disabled = true;
    for (const model of options) select.add(new Option(model.title, model.key));
    select.value = available ? choices[kind] : '';
    select.required = true;
    button.textContent = 'Сохранить выбор';
    button.disabled = options.length === 0;
    form.onsubmit = (event) => {
      event.preventDefault();
      const key = select.value;
      run(async () => {
        await api('/settings/model', 'PUT', { kind, key });
        notice('Модель сохранена для следующих встреч.');
      }, button);
    };
    form.append(label, select, button);
    return form;
  });
  byId('model-forms').replaceChildren(...forms);
  view('settings');
  byId('context-text').focus();
}

byId('open-settings').onclick = () => run(loadSettings, byId('open-settings'));
byId('context-form').onsubmit = (event) => {
  event.preventDefault();
  const text = byId('context-text').value;
  const terms = byId('context-terms').value.split('\n').map((term) => term.trim()).filter(Boolean);
  run(async () => {
    await api('/settings/context', 'PUT', { text, terms });
    notice('Контекст сохранён для следующих встреч.');
  }, event.submitter);
};

const documentLabels = { pending: 'Индексируется', ready: 'Готов к поиску', failed: 'Не удалось извлечь текст' };
async function loadDocuments() {
  const { documents } = await api('/documents');
  const rows = documents.map((doc) => {
    const item = document.createElement('li');
    const remove = document.createElement('button');
    remove.textContent = 'Удалить «' + doc.name + '»';
    remove.onclick = () => run(async () => {
      if (!window.confirm('Удалить документ «' + doc.name + '»?')) return;
      await api('/documents/' + encodeURIComponent(doc.id), 'DELETE');
      byId('search-results').replaceChildren();
      await loadDocuments();
    }, remove);
    item.append(document.createTextNode(doc.name + ' · ' + documentLabels[doc.state]), remove);
    return item;
  });
  byId('document-list').replaceChildren(...rows);
  view('documents');
}

byId('open-documents').onclick = () => run(loadDocuments, byId('open-documents'));
byId('refresh-documents').onclick = () => run(loadDocuments, byId('refresh-documents'));
byId('documents-back').onclick = () => { view('history'); notice(); };
byId('upload-form').onsubmit = (event) => {
  event.preventDefault();
  const file = byId('document-file').files[0];
  if (!file || pending) return;
  const ext = file.name.split('.').pop().toLowerCase();
  const format = ext === 'markdown' ? 'md' : ext;
  if (!['md', 'txt', 'pdf'].includes(format) || !file.size || file.size > 2 * 1024 * 1024) {
    notice('Выберите непустой TXT, Markdown или PDF размером до 2 МБ.');
    return;
  }
  run(async () => {
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    await api('/documents', 'POST', { name: file.name, format, content });
    byId('upload-form').reset();
    await loadDocuments();
  }, event.submitter);
};

byId('search-form').onsubmit = (event) => {
  event.preventDefault();
  const query = byId('document-query').value.trim();
  if (!query || pending) return;
  byId('search-results').replaceChildren();
  run(async () => {
    const { fragments } = await api('/documents/search', 'POST', { query });
    const rows = (fragments.length ? fragments : ['Совпадений нет.']).map((fragment) => {
      const row = document.createElement('li');
      row.className = 'event-text';
      row.textContent = fragment;
      return row;
    });
    byId('search-results').replaceChildren(...rows);
  }, event.submitter);
};

byId('logout').onclick = () => run(async () => {
  await api('/auth/logout', 'POST');
  emailStep();
  signedOut('Вы вышли из кабинета.');
}, byId('logout'));

const applicationsPath = '/applications';
const applicationStatusLabels = {
  draft: 'Черновик', queued: 'В очереди', dispatching: 'Обрабатывается', cancelled: 'Отменён',
  submitted: 'Принят тестовой площадкой', rejected: 'Отклонён тестовой площадкой',
  failed: 'Не отправлен: лимит попыток исчерпан', unknown: 'Исход не подтверждён',
};
const applicationEventLabels = {
  draft_created: 'Черновик сохранён', draft_edited: 'Новая версия черновика сохранена',
  confirmed: 'Версия подтверждена', cancelled_by_user: 'Отменён пользователем',
  dispatch_started: 'Начата тестовая подача', accepted_by_fake: 'Получена тестовая квитанция',
  rejected_by_fake: 'Имитатор отклонил отклик', not_sent_retry: 'Отклик не принят; запланирован ограниченный повтор',
  retry_budget_exhausted: 'Попытки исчерпаны; отклик не принят', access_unavailable: 'Отменён: доступ недействителен',
  submission_uncertain: 'Ответ о приёме не получен', lease_expired: 'Обработка прервалась, исход не подтверждён',
  reconciled: 'Квитанция найдена при сверке', receipt_not_verified: 'Сверка не подтвердила приём',
};
let applicationCursor = null;
let activeApplication = null;
let applicationConfirmKey = null;

function resetApplications() {
  applicationCursor = null;
  activeApplication = null;
  applicationConfirmKey = null;
  for (const id of ['application-draft-form', 'application-edit-form', 'application-search-form', 'hh-campaign-form']) byId(id).reset();
  for (const id of [
    'application-list', 'application-account', 'application-vacancy', 'application-resume', 'application-edit-resume',
    'application-title', 'application-status', 'application-preview-account', 'application-preview-employer',
    'application-preview-vacancy', 'application-preview-resume', 'application-version', 'application-preview-letter',
    'application-events', 'application-receipt', 'hh-campaign-status',
  ]) byId(id).replaceChildren();
  byId('application-detail').hidden = true;
}

function setApplicationOptions(id, items, label, placeholder) {
  const select = byId(id);
  const previous = select.value;
  const options = items.map((item) => new Option(label(item), item.id));
  if (!options.length) options.push(new Option(placeholder, ''));
  select.replaceChildren(...options);
  if (items.some((item) => item.id === previous)) select.value = previous;
}

function resumeLabel(resume) {
  return resume.title + ' · версия ' + resume.version;
}

function applicationAccountPath(id) {
  return applicationsPath + '/accounts/' + encodeURIComponent(id);
}

async function loadApplicationCatalog() {
  byId('application-save').disabled = true;
  const account = byId('application-account').value;
  const query = byId('application-query').value.trim();
  const result = account ? await Promise.all([
    api(applicationAccountPath(account) + '/vacancies?q=' + encodeURIComponent(query)),
    api(applicationAccountPath(account) + '/resumes'),
  ]) : [{ vacancies: [] }, { resumes: [] }];
  const [{ vacancies }, { resumes }] = result;
  setApplicationOptions('application-vacancy', vacancies, (v) => v.title + ' · ' + v.employer, 'Нет вакансий');
  setApplicationOptions('application-resume', resumes, resumeLabel, 'Нет резюме');
  byId('application-no-vacancies').hidden = !!vacancies.length || !account;
  byId('application-save').disabled = !vacancies.length || !resumes.length;
}

async function loadApplicationList(reset) {
  const list = byId('application-list');
  if (reset) {
    applicationCursor = null;
    list.replaceChildren();
    byId('application-empty').hidden = true;
    byId('application-more').hidden = true;
  }
  const query = applicationCursor ? '?cursor=' + encodeURIComponent(applicationCursor) : '';
  const { items, nextCursor } = await api(applicationsPath + query);
  for (const item of items) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.vacancy.title + ' · ' + applicationStatusLabels[item.status];
    button.onclick = () => run(() => loadApplicationDetail(item.id), button);
    row.append(button);
    list.append(row);
  }
  applicationCursor = nextCursor;
  byId('application-more').hidden = !nextCursor;
  byId('application-empty').hidden = list.childElementCount > 0;
}

async function openApplications() {
  byId('application-hub').hidden = false;
  byId('application-detail').hidden = true;
  view('applications');
  const { accounts } = await api(applicationsPath + '/accounts');
  setApplicationOptions('application-account', accounts, (account) => account.title, 'Нет аккаунта');
  // These functions render on success. Do not leave one rendering after the
  // other has rejected with 401 and run() has cleared this session's UI.
  await loadApplicationList(true);
  await loadApplicationCatalog();
}

function showApplicationEditor(editing) {
  const draft = activeApplication?.status === 'draft';
  byId('application-edit-form').hidden = !editing;
  byId('application-edit').hidden = !draft || editing;
  byId('application-confirm').hidden = !draft || editing;
  byId('application-refresh').hidden = editing;
}

async function loadApplicationDetail(id, focus = true) {
  const next = await api(applicationsPath + '/' + encodeURIComponent(id));
  if (activeApplication?.id !== id || activeApplication.version !== next.version) {
    applicationConfirmKey = null;
  }
  activeApplication = next;
  const { status, version, preview, history, receipt } = next;
  byId('application-title').textContent = preview.vacancy.title;
  byId('application-status').textContent = applicationStatusLabels[status];
  byId('application-version').textContent = version;
  byId('application-preview-account').textContent = preview.account.title;
  byId('application-preview-employer').textContent = preview.vacancy.employer;
  byId('application-preview-vacancy').textContent = preview.vacancy.title;
  byId('application-preview-resume').textContent = resumeLabel(preview.resume);
  byId('application-preview-letter').textContent = preview.letter || 'Без письма';
  byId('application-uncertain').hidden = status !== 'unknown';
  byId('application-cancel').hidden = status !== 'queued';
  byId('application-receipt').textContent = receipt ? 'Тестовая квитанция: ' + receipt : '';
  byId('application-receipt').hidden = !receipt;
  byId('application-events').replaceChildren(...history.map((entry) => {
    const row = document.createElement('li');
    row.textContent = date.format(new Date(entry.at)) + ' · ' +
      (applicationEventLabels[entry.code] || applicationStatusLabels[entry.status]);
    return row;
  }));
  showApplicationEditor(false);
  byId('application-hub').hidden = true;
  byId('application-detail').hidden = false;
  if (focus) byId('application-detail-back').focus();
}

async function refreshAfterApplicationWrite(id, message = '') {
  try {
    await loadApplicationDetail(id, false);
    if (message) notice(message);
  } catch (error) {
    if (error.status === 401 || error.status === 404) throw error;
    notice('Статус не удалось проверить. Обновите статус перед следующим действием.',
      () => loadApplicationDetail(id, false));
    byId('application-confirm').hidden = true;
    byId('application-edit').hidden = true;
    byId('application-cancel').hidden = true;
  }
}

// Local campaign handoff only; never send this data to the cabinet API or browser storage.
const HH_CAMPAIGN_MAX_ROWS = 20;
const HH_CAMPAIGN_MAX_LINE_LENGTH = 120;
const HH_CAMPAIGN_MAX_LETTER_LENGTH = 4000;
const HH_CAMPAIGN_MAX_LIMIT = 20;
const HH_CAMPAIGN_FILENAME = 'hh-campaign.json';

function campaignLines(id, label) {
  const lines = [];
  const seen = new Set();
  for (const raw of byId(id).value.split(/\r\n?|\n/)) {
    const line = raw.normalize('NFC').trim().replace(/\s+/gu, ' ');
    if (!line) continue;
    if (line.length > HH_CAMPAIGN_MAX_LINE_LENGTH) throw new Error(label + ' — до 120 символов в строке.');
    const key = line.toLowerCase();
    if (!seen.has(key)) { seen.add(key); lines.push(line); }
  }
  if (!lines.length || lines.length > HH_CAMPAIGN_MAX_ROWS) throw new Error(label + ' — от 1 до 20 уникальных строк.');
  return lines;
}

byId('hh-campaign-form').onsubmit = (event) => {
  event.preventDefault();
  const status = byId('hh-campaign-status');
  status.textContent = '';
  let validationComplete = false;
  let objectUrl;
  let link;
  try {
    const companies = campaignLines('hh-companies', 'Компании');
    const vacancyTerms = campaignLines('hh-vacancy-terms', 'Ключевые фразы');
    const resumeUrl = byId('hh-resume-url').value;
    if (!/^https:\/\/hh\.ru\/resume\/[A-Za-z0-9]{1,128}$/.test(resumeUrl)) {
      throw new Error('Укажите ссылку вида https://hh.ru/resume/ и идентификатор из латинских букв и цифр, без параметров.');
    }
    const letter = byId('hh-letter').value;
    if (letter.length > HH_CAMPAIGN_MAX_LETTER_LENGTH) throw new Error('Письмо — до 4000 символов.');
    const limitText = byId('hh-limit').value;
    const limit = Number(limitText);
    if (!/^[0-9]+$/.test(limitText) || !Number.isInteger(limit) || limit < 1 || limit > HH_CAMPAIGN_MAX_LIMIT) {
      throw new Error('Число откликов за запуск — целое число от 1 до 20.');
    }
    const campaign = { version: 1, companies, vacancyTerms, resumeUrl, letter, limit };
    validationComplete = true;
    objectUrl = URL.createObjectURL(new Blob([JSON.stringify(campaign, null, 2)], { type: 'application/json' }));
    link = document.createElement('a');
    link.href = objectUrl;
    link.download = HH_CAMPAIGN_FILENAME;
    document.body.append(link);
    link.click();
    status.textContent = 'Файл ' + HH_CAMPAIGN_FILENAME + ' подготовлен. Импортируйте его в «Помощник автооткликов» в Chrome.';
  } catch (error) {
    status.textContent = validationComplete ? 'Не удалось скачать настройки. Попробуйте снова.' : error.message;
  } finally {
    link?.remove();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
};

byId('open-applications').onclick = () => run(openApplications, byId('open-applications'));
byId('applications-back').onclick = () => { view('history'); notice(); };
byId('application-detail-back').onclick = () => run(openApplications, byId('application-detail-back'));
byId('application-more').onclick = () => run(() => loadApplicationList(false), byId('application-more'));
byId('application-account').onchange = () => run(loadApplicationCatalog);
byId('application-search-form').onsubmit = (event) => {
  event.preventDefault();
  run(loadApplicationCatalog, event.submitter);
};

byId('application-draft-form').onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const application = await api(applicationsPath + '/drafts', 'POST', {
      accountId: byId('application-account').value,
      vacancyId: byId('application-vacancy').value,
      resumeId: byId('application-resume').value,
      letter: byId('application-letter').value,
    });
    byId('application-letter').value = '';
    await loadApplicationDetail(application.id);
  }, event.submitter);
};

byId('application-edit').onclick = () => run(async () => {
  const { preview } = activeApplication;
  const { resumes } = await api(applicationAccountPath(preview.account.id) + '/resumes');
  setApplicationOptions('application-edit-resume', resumes, resumeLabel, 'Нет резюме');
  byId('application-edit-resume').value = preview.resume.id;
  byId('application-edit-letter').value = preview.letter;
  showApplicationEditor(true);
  byId('application-edit-letter').focus();
}, byId('application-edit'));

byId('application-edit-close').onclick = () => {
  showApplicationEditor(false);
  byId('application-edit').focus();
};

byId('application-edit-form').onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const { id, version } = activeApplication;
    let message = '';
    try {
      await api(applicationsPath + '/' + id, 'PATCH', {
        version, resumeId: byId('application-edit-resume').value, letter: byId('application-edit-letter').value,
      });
    } catch (error) {
      if (error.status !== 409) throw error;
      message = error.message;
    }
    await refreshAfterApplicationWrite(id, message);
  }, event.submitter);
};

byId('application-confirm').onclick = () => run(async () => {
  const { id, version } = activeApplication;
  applicationConfirmKey ??= crypto.randomUUID();
  let message = '';
  try {
    await api(applicationsPath + '/' + id + '/confirm', 'POST', { version }, { 'Idempotency-Key': applicationConfirmKey });
  } catch (error) {
    if (error.status === 409) message = error.message;
    else if (!error.status || error.status >= 500) {
      message = 'Ответ на подтверждение потерян. Ниже показан проверенный статус отклика.';
    } else throw error;
  }
  await refreshAfterApplicationWrite(id, message);
}, byId('application-confirm'));

byId('application-cancel').onclick = () => run(async () => {
  const { id } = activeApplication;
  let message = '';
  try { await api(applicationsPath + '/' + id + '/cancel', 'POST'); }
  catch (error) {
    if (error.status !== 409) throw error;
    message = error.message;
  }
  await refreshAfterApplicationWrite(id, message);
}, byId('application-cancel'));

byId('application-refresh').onclick = () => run(
  () => loadApplicationDetail(activeApplication.id, false), byId('application-refresh'),
);

run(async () => {
  try {
    const { user } = await api('/me');
    showProfile(user);
    await runHistory();
  } catch (error) {
    if (error.status !== 401) throw error;
    signedOut();
  }
});
`;
