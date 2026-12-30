import { cabinetPracticeScript } from './cabinet-practice-browser.js';
// Served as a separate same-origin asset so the page can forbid inline scripts.
export const browserScript = String.raw`
'use strict';
const byId = (id) => document.getElementById(id);
const historyList = byId('meetings');
const eventsList = byId('events');
const date = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
let email = '';
let cursor = null;
let eventCursor = null;
let currentMeetingId = null;
let pending = false;
let contextRows = [];
let editingContextId = null;
let contextBaseline = '';
let reviewPollTimer = 0;
let reviewPollCount = 0;
let documentRows = [];
let semanticSettings = { enabled: false, providerEnabled: false, modelKey: null, updatedAt: null };
let documentUsage = null;
let serverLatencyImpact = null;
let lastSettingsSnapshot = null;
let documentPollCount = 0;
const DOCUMENT_POLL_MAX_ATTEMPTS = 25;
const MAX_CLIENT_DOCUMENT_BYTES = 2 * 1024 * 1024;
const SUPPORTED_CLIENT_FORMATS = ['txt', 'md', 'pdf', 'docx'];
let viewVersion = 0;
let sessionVersion = 0;
let latencyPollTimer = 0;
let latencyPollBackoff = 15_000;
let latencyRequest = false;
let latencyRequestGeneration = 0;
let hhPollTimer = 0;
let hhPollCount = 0;
let hhPollGeneration = 0;
const HH_POLL_INTERVAL_MS = 3_000;
const HH_POLL_MAX_ATTEMPTS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let pendingDesktopHandoff = (() => {
  const raw = new URLSearchParams(window.location.search).get('desktop_handoff') || '';
  return UUID_RE.test(raw) ? raw : '';
})();

function clearDesktopHandoffParam() {
  pendingDesktopHandoff = '';
  const url = new URL(window.location.href);
  if (url.searchParams.has('desktop_handoff')) {
    url.searchParams.delete('desktop_handoff');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  byId('desktop-handoff-banner').hidden = true;
  byId('desktop-handoff-login-note').hidden = true;
}

function syncDesktopHandoffUi(isSignedIn) {
  const active = Boolean(pendingDesktopHandoff);
  byId('desktop-handoff-banner').hidden = !(active && isSignedIn);
  byId('desktop-handoff-login-note').hidden = !(active && !isSignedIn);
}

function notice(message = '', retry = null) {
  byId('notice').textContent = message;
  byId('retry').hidden = !retry;
  byId('retry').onclick = retry ? () => run(retry) : null;
}

function view(name) {
  viewVersion++;
  leaveCabinetPractice(name);
  if (name !== 'settings') {
    latencyRequestGeneration++;
    latencyRequest = false;
    if (latencyPollTimer) { clearTimeout(latencyPollTimer); latencyPollTimer = 0; }
  }
  if (name !== 'documents' && documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (name !== 'detail' && reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = 0; }
  if (name !== 'applications') {
    hhPollGeneration++;
    if (hhPollTimer) { clearTimeout(hhPollTimer); hhPollTimer = 0; }
  }
  for (const id of ['login', 'history', 'detail', 'settings', 'documents', 'applications', 'billing', 'goals', 'practice']) byId(id).hidden = id !== name;
}

function signedOut(message) {
  sessionVersion++;
  resetCabinetPractice();
  latencyRequestGeneration++;
  if (latencyPollTimer) { clearTimeout(latencyPollTimer); latencyPollTimer = 0; }
  latencyRequest = false;
  if (documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = 0; }
  hhPollGeneration++;
  if (hhPollTimer) { clearTimeout(hhPollTimer); hhPollTimer = 0; }
  byId('logout').hidden = true;
  byId('identity').textContent = '';
  historyList.replaceChildren();
  eventsList.replaceChildren();
  byId('meeting-title').textContent = '';
  byId('meeting-date').textContent = '';
  byId('meeting-state').textContent = '';
  byId('review-coverage').textContent = '';
  byId('review-progress').textContent = '';
  byId('continue-review').hidden = true;
  for (const id of ['review-question-coverage', 'review-observed-gaps', 'review-practice-topics']) byId(id).replaceChildren();
  for (const id of ['review-question-coverage-block', 'review-observed-gaps-block', 'review-practice-topics-block']) byId(id).hidden = true;
  clearReviewSource();
  renderDemoReview();
  byId('delete-meeting').hidden = true;
  byId('no-events').hidden = true;
  byId('code').value = '';
  byId('email').value = '';
  byId('account-password-input').value = '';
  byId('account-password-status').textContent = '';
  byId('account-password-delete').hidden = true;
  email = '';
  byId('context-form').reset();
  byId('context-form').hidden = true;
  byId('context-name').value = '';
  byId('context-list').replaceChildren();
  byId('context-empty').hidden = true;
  byId('context-create').hidden = false;
  contextRows = []; editingContextId = null; contextBaseline = '';
  documentRows = [];
  semanticSettings = { enabled: false, providerEnabled: false, modelKey: null, updatedAt: null };
  documentUsage = null;
  serverLatencyImpact = null;
  lastSettingsSnapshot = null;
  byId('model-reconciliation-notice').textContent = '';
  byId('model-reconciliation-notice').hidden = true;
  byId('model-forms').replaceChildren();
  byId('model-latency-list').replaceChildren();
  byId('model-latency-status').textContent = '';
  byId('billing-models-summary').replaceChildren();
  byId('upload-form').reset();
  byId('document-dropzone-text').textContent = 'Перетащите файлы сюда или нажмите для выбора';
  byId('upload-progress').textContent = '';
  byId('upload-progress').hidden = true;
  byId('search-form').reset();
  byId('search-mode').textContent = '';
  byId('semantic-status').textContent = '';
  byId('semantic-enable').hidden = false;
  byId('semantic-revoke').hidden = true;
  byId('documents-quota').textContent = '';
  byId('documents-latency-impact').replaceChildren();
  byId('context-latency-impact').replaceChildren();
  byId('context-char-count').textContent = '0 / 20 000 символов';
  for (const id of ['document-list', 'search-results', 'review-status', 'review-questions']) byId(id).replaceChildren();
  byId('documents-empty').hidden = true;
  cursor = null;
  resetApplications();
  view('login');
  syncDesktopHandoffUi(false);
  notice(message);
}

async function api(path, method = 'GET', body, extraHeaders = {}) {
  const requestSession = sessionVersion;
  const headers = method === 'GET' ? {} : { 'X-Cabinet-Request': '1', ...extraHeaders };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/cabinet/api' + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
  });
  if (requestSession !== sessionVersion) { const stale = new Error('Устаревший запрос'); stale.stale = true; throw stale; }
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const errorCode = result.error || result.message;
    const friendly = errorCode === 'not_allowed'
      ? 'Регистрация для этой почты сейчас закрыта. Используйте приглашённый адрес или свяжитесь с поддержкой.'
      : null;
    const error = new Error(friendly || result.message || 'Не удалось выполнить запрос');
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
    if (error.stale) return;
    else if (error.status === 401) signedOut('Сессия закончилась. Войдите снова.');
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
  const renderVersion = viewVersion;
  const page = await api('/meetings' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  if (renderVersion !== viewVersion || byId('history').hidden) return;
  const existing = new Set(Array.from(historyList.querySelectorAll('[data-meeting]'), (item) => item.dataset.meeting));
  for (const meeting of page.meetings) {
    if (existing.has(meeting.id)) continue;
    const row = document.createElement('li');
    row.dataset.meeting = meeting.id;
    const button = document.createElement('button');
    button.textContent = (meeting.title || 'Встреча без названия') + ' · ' + date.format(new Date(meeting.startedAt));
    button.onclick = () => run(() => loadDetail(meeting.id), button);
    row.append(button);
    historyList.append(row);
  }
  cursor = page.nextCursor;
  byId('more').hidden = !cursor;
  byId('empty').hidden = historyList.childElementCount > 0;
}

const eventLabels = { utterance: 'Реплика', request: 'Запрос', answer: 'Ответ', service: 'Событие встречи' };
function renderEventRow(event) {
  const row = document.createElement('li'); row.dataset.event = event.id;
  const label = document.createElement('strong');
  const speaker = event.lane === 'them' ? 'Собеседник' : event.lane === 'me' ? 'Вы' : typeof event.speaker === 'string' ? event.speaker : typeof event.source === 'string' ? event.source : '';
  const partial = event.type === 'answer' && event.outcome !== 'done' ? ' · Ответ неполный: ' + event.outcome : '';
  label.textContent = (eventLabels[event.type] || 'Событие') + (speaker ? ' · ' + speaker : '') + partial + ' · ' + date.format(new Date(event.at));
  row.append(label);
  if (typeof event.text === 'string' && event.text) {
    const text = document.createElement('p'); text.className = 'event-text'; text.textContent = event.text; row.append(text);
  }
  return row;
}
const reviewLabels = {
  pending: 'Разбор готовится',
  ready: 'Разбор готов',
  partial: 'Частичный разбор готов',
  failed: 'Разбор не удался — можно повторить',
  unavailable: 'Разбор недоступен',
  worker_unavailable: 'Воркер разбора сейчас недоступен — попробуйте позже',
  rate_limited: 'Слишком много запросов на разбор — подождите немного',
  missing: 'Разбор ещё не запрошен',
  outdated: 'Данные изменились — нужен повторный разбор',
  empty: 'Нет событий для разбора',
  not_applicable: 'Разбор доступен после завершения встречи',
};
const reviewStageLabels = {
  queued: 'В очереди',
  chunking: 'Анализ фрагментов',
  synthesizing: 'Сборка итогового разбора',
  partial: 'Частичный результат',
  ready: 'Готово',
  failed: 'Ошибка',
  legacy: 'Прежняя версия v1',
};
const reviewItemKinds = { topic: 'Тема', observation: 'Наблюдение', recommendation: 'Рекомендация' };
const questionStatusLabels = {
  answered: 'Отвечен',
  partial: 'Частично',
  interrupted: 'Прерван',
  unanswered_in_recording: 'Нет ответа в записи',
  unclear_attribution: 'Неясный спикер',
};
const priorityLabels = { high: 'Высокий приоритет', medium: 'Средний приоритет', low: 'Низкий приоритет' };
function appendEvidenceLinks(li, evidenceList) {
  for (const evidence of evidenceList ?? []) {
    const quote = document.createElement('blockquote');
    quote.textContent = '«' + evidence.quote + '»';
    li.append(quote);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'secondary';
    link.textContent = 'К источнику';
    link.onclick = () => run(() => loadSource(evidence.eventId), link);
    li.append(link);
  }
}
function renderReview(result) {
  const isV1Legacy = result.state === 'ready' && (result.legacy === true || result.reviewVersion === 1);
  let statusMessage = reviewLabels[result.state] || 'Статус разбора неизвестен';
  if (result.state === 'pending' && result.reviewVersion === 2) {
    const stage = reviewStageLabels[result.processingStage] || 'Обработка';
    statusMessage = 'Разбор готовится · ' + stage + (result.workerOnline === false ? ' (воркер временно недоступен — задача ждёт восстановления)' : '');
  } else if (result.state === 'rate_limited' && Number.isFinite(result.retryAfterSeconds)) {
    statusMessage = 'Слишком много запросов на разбор — повторите через ' + Math.ceil(result.retryAfterSeconds) + ' с';
  } else if (isV1Legacy) {
    statusMessage = 'Прежний частичный разбор (v1) — можно запустить полный разбор v2';
  }
  byId('review-status').textContent = statusMessage;

  const progress = result.progress;
  const progressParts = [];
  if (progress) {
    progressParts.push('Чанки: ' + progress.completedChunks + '/' + progress.plannedChunks);
    progressParts.push('События: ' + progress.coveredEvents + '/' + progress.totalEligibleEvents);
    if (result.state === 'pending' && result.reviewVersion === 2) {
      progressParts.push(result.workerOnline ? (result.modelReady ? 'Воркер и модель готовы' : 'Воркер в сети (модель: ' + (result.modelStatus || 'unknown') + ')') : 'Воркер не в сети');
    }
  }
  if (result.state === 'failed' && result.failureCode) {
    progressParts.push('Код ошибки: ' + result.failureCode);
  }
  byId('review-progress').textContent = progressParts.join(' · ');

  const canContinue = result.state === 'partial' && result.canContinue === true;
  byId('continue-review').hidden = !canContinue;
  const hasFindings = result.state === 'ready' || result.state === 'partial';
  const items = hasFindings ? (result.items ?? []) : [];
  byId('review-questions').replaceChildren(...items.map((item) => {
    const li = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = reviewItemKinds[item.kind] || item.kind;
    li.append(title);
    const summary = document.createElement('p');
    summary.textContent = item.text;
    li.append(summary);
    appendEvidenceLinks(li, item.evidence);
    return li;
  }));

  const questionCoverage = hasFindings && Array.isArray(result.questionCoverage) ? result.questionCoverage : [];
  byId('review-question-coverage-block').hidden = !questionCoverage.length;
  byId('review-question-coverage').replaceChildren(...questionCoverage.map((entry) => {
    const li = document.createElement('li');
    const heading = document.createElement('strong');
    heading.textContent = (questionStatusLabels[entry.status] || entry.status) + ' · ' + entry.question;
    const summary = document.createElement('p');
    summary.textContent = entry.summary;
    li.append(heading, summary);
    appendEvidenceLinks(li, entry.evidence);
    return li;
  }));

  const observedGaps = hasFindings && Array.isArray(result.observedGaps) ? result.observedGaps : [];
  byId('review-observed-gaps-block').hidden = !observedGaps.length;
  byId('review-observed-gaps').replaceChildren(...observedGaps.map((entry) => {
    const li = document.createElement('li');
    const heading = document.createElement('strong');
    heading.textContent = entry.topic;
    const detail = document.createElement('p');
    detail.textContent = entry.gap;
    li.append(heading, detail);
    appendEvidenceLinks(li, entry.evidence);
    return li;
  }));

  const practiceTopics = hasFindings && Array.isArray(result.practiceTopics) ? result.practiceTopics : [];
  byId('review-practice-topics-block').hidden = !practiceTopics.length;
  byId('review-practice-topics').replaceChildren(...practiceTopics.map((entry) => {
    const li = document.createElement('li');
    const heading = document.createElement('strong');
    heading.textContent = entry.topic + ' · ' + (priorityLabels[entry.priority] || entry.priority);
    const recommendation = document.createElement('p');
    recommendation.textContent = entry.recommendation;
    li.append(heading, recommendation);
    appendEvidenceLinks(li, entry.evidence);
    appendCabinetPracticeTopic(li, currentMeetingId, entry);
    return li;
  }));

  const coverage = hasFindings && result.coverage;
  if (coverage && result.reviewVersion === 2) {
    byId('review-coverage').textContent =
      'Охват v2: ' + coverage.coveredEvents + ' из ' + coverage.totalEligibleEvents + ' событий · чанки ' +
      coverage.completedChunks + '/' + coverage.plannedChunks +
      (coverage.excludedEvents ? ' (исключено служебных/пустых: ' + coverage.excludedEvents + ')' : '') +
      (coverage.partial ? ' · частичный охват (достигнут лимит чанков, можно продолжить)' : ' · полный охват сохранённой истории') +
      '. Полнота доставки событий не подтверждена (deliveryConfirmed: false).';
  } else if (coverage) {
    byId('review-coverage').textContent =
      'Охват (устаревший v1): включено ' + coverage.includedEvents + ' из как минимум ' + coverage.storedEventsAtLeast + ' событий' +
      (coverage.truncated ? ' (часть истории не вошла)' : '') +
      '. Это анализ сохранённых данных, не доказательство произнесённого ответа.';
  } else {
    byId('review-coverage').textContent = '';
  }
}
async function loadReview(poll = false) {
  const meetingId = currentMeetingId;
  const renderVersion = viewVersion;
  const requestSession = sessionVersion;
  const result = await api('/meetings/' + encodeURIComponent(meetingId) + '/review');
  if (meetingId !== currentMeetingId || renderVersion !== viewVersion || requestSession !== sessionVersion || byId('detail').hidden) return result;
  renderReview(result);
  if (reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = 0; }
  if (result.state === 'pending' && reviewPollCount < 5) {
    reviewPollCount++;
    reviewPollTimer = window.setTimeout(() => {
      if (requestSession !== sessionVersion || renderVersion !== viewVersion || byId('detail').hidden) return;
      run(() => loadReview(true));
    }, 2500);
  } else if (!poll) reviewPollCount = 0;
  return result;
}
function clearReviewSource() {
  byId('review-source-event').replaceChildren();
  byId('review-source').hidden = true;
}

async function loadSource(eventId) {
  const meetingId = currentMeetingId;
  const renderVersion = viewVersion;
  const { event } = await api('/meetings/' + encodeURIComponent(meetingId) + '/events/' + encodeURIComponent(eventId));
  if (meetingId !== currentMeetingId || renderVersion !== viewVersion || byId('detail').hidden) return;
  clearReviewSource();
  let row = eventsList.querySelector('[data-event="' + eventId + '"]');
  if (!row) {
    row = renderEventRow(event);
    byId('review-source-event').append(row);
    byId('review-source').hidden = false;
  }
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'center' });
}
function renderDemoReview(review) {
  const details = byId('demo-review');
  details.hidden = !review;
  details.open = false;
  byId('demo-review-summary').textContent = review?.summary ?? '';
  byId('demo-review-questions').replaceChildren(...(review?.questions ?? []).map(({ question, answer }) => {
    const item = document.createElement('li');
    item.className = 'event-text';
    item.textContent = question + '\n' + (answer ?? 'Нет завершённого ответа');
    return item;
  }));
}

async function loadDetail(id) {
  if (reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = 0; }
  currentMeetingId = id;
  view('detail');
  const renderVersion = viewVersion;
  reviewPollCount = 0;
  eventCursor = null;
  eventsList.replaceChildren();
  clearReviewSource();
  renderDemoReview();
  byId('meeting-title').textContent = 'Загружаем встречу…';
  byId('meeting-date').textContent = '';
  byId('meeting-state').textContent = '';
  byId('review-coverage').textContent = '';
  byId('review-progress').textContent = '';
  byId('continue-review').hidden = true;
  byId('review-questions').replaceChildren();
  for (const id of ['review-question-coverage', 'review-observed-gaps', 'review-practice-topics']) byId(id).replaceChildren();
  for (const id of ['review-question-coverage-block', 'review-observed-gaps-block', 'review-practice-topics-block']) byId(id).hidden = true;
  byId('review-status').textContent = '';
  byId('request-review').disabled = true;
  byId('delete-meeting').hidden = true;
  byId('no-events').hidden = true;
  byId('events-more').hidden = true;
  const first = await api('/meetings/' + encodeURIComponent(id) + '/events?limit=50');
  if (currentMeetingId !== id || renderVersion !== viewVersion) return;
  const { meeting, events, nextCursor, demoReview } = first;
  renderDemoReview(demoReview);
  byId('meeting-title').textContent = meeting.title || 'Встреча без названия';
  byId('meeting-date').textContent = date.format(new Date(meeting.startedAt)) +
    (meeting.state === 'closed' ? ' · Завершена' : ' · Идёт');
  eventCursor = nextCursor;
  byId('events-more').hidden = !eventCursor;
  byId('delete-meeting').hidden = meeting.state !== 'closed';
  byId('request-review').disabled = meeting.state !== 'closed';
  byId('meeting-state').textContent = meeting.state === 'closed' ? 'Завершена' : 'Активна';
  await loadReview();
  if (currentMeetingId !== id || renderVersion !== viewVersion) return;
  const rows = events.map(renderEventRow);
  eventsList.replaceChildren(...rows);
  byId('no-events').hidden = rows.length > 0;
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
  email = user.email;
  byId('identity').textContent = user.email;
  byId('logout').hidden = false;
  emailStep();
  syncDesktopHandoffUi(true);
}

byId('code-form').onsubmit = (event) => {
  event.preventDefault();
  const code = byId('code').value;
  run(async () => {
    const { user } = await api('/auth/confirm', 'POST', { email, code });
    showProfile(user);
    await openInitialSection();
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
byId('request-review').onclick = () => run(async () => {
  const meetingId = currentMeetingId;
  const renderVersion = viewVersion;
  const result = await api('/meetings/' + encodeURIComponent(meetingId) + '/review', 'POST', {});
  if (renderVersion !== viewVersion || meetingId !== currentMeetingId) return;
  renderReview(result);
  reviewPollCount = 0;
  if (result.state === 'pending') await loadReview();
}, byId('request-review'));
byId('continue-review').onclick = () => run(async () => {
  const meetingId = currentMeetingId;
  const renderVersion = viewVersion;
  const result = await api('/meetings/' + encodeURIComponent(meetingId) + '/review', 'POST', { continuePartial: true });
  if (renderVersion !== viewVersion || meetingId !== currentMeetingId) return;
  renderReview(result);
  reviewPollCount = 0;
  if (result.state === 'pending') await loadReview();
}, byId('continue-review'));
byId('refresh-review').onclick = () => run(() => loadReview(), byId('refresh-review'));
byId('events-more').onclick = () => run(async () => {
  if (!eventCursor) return;
  const meetingId = currentMeetingId;
  const renderVersion = viewVersion;
  const page = await api('/meetings/' + encodeURIComponent(meetingId) + '/events?limit=50&cursor=' + encodeURIComponent(eventCursor));
  if (renderVersion !== viewVersion || meetingId !== currentMeetingId) return;
  eventCursor = page.nextCursor;
  byId('events-more').hidden = !eventCursor;
  const ids = new Set(Array.from(eventsList.children, (item) => item.dataset.event));
  eventsList.append(...page.events.filter((event) => !ids.has(event.id)).map(renderEventRow));
  const openSource = byId('review-source-event').firstElementChild?.dataset.event;
  if (page.events.some((event) => event.id === openSource)) clearReviewSource();
}, byId('events-more'));
byId('delete-meeting').onclick = () => run(async () => {
  if (!confirm('Удалить историю этой встречи без возможности восстановления?')) return;
  await api('/meetings/' + encodeURIComponent(currentMeetingId), 'DELETE');
  currentMeetingId = null; await loadHistory(true);
}, byId('delete-meeting'));
byId('settings-back').onclick = () => {
  if (!confirmContextDiscard()) return;
  byId('context-form').reset();
  byId('context-form').hidden = true;
  byId('context-create').hidden = false;
  editingContextId = null;
  contextBaseline = '';
  run(runHistory, byId('settings-back'));
};

const modelLabels = { speech: 'Распознавание речи', text: 'Текстовые ответы', vision: 'Ответы по скриншотам' };
function cleanModelName(model) {
  if (!model) return 'Модель не настроена';
  const raw = typeof model === 'string' ? model : (model.title || model.key || 'Модель не настроена');
  const cleaned = String(raw)
    .replace(/\s*[·|—-]\s*(getapi|openrouter|polza|nexara|deepgram|openai|anthropic)\b(\s*\([^)]*\))?/gi, '')
    .replace(/\s*\((?:getapi|openrouter|polza|nexara)\)/gi, '')
    .replace(/\s*·\s*80\s*ms\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*[·|—-]\s*$/, '')
    .trim();
  return cleaned || raw;
}
function extractLatencyMs(metric) {
  if (!metric || metric.status === 'unavailable' || metric.status === 'unchecked' || metric.stale || metric.status === 'stale') return null;
  if (metric.p50Ms !== null && metric.p50Ms !== undefined && Number.isFinite(metric.p50Ms) && metric.p50Ms >= 0) return Math.round(metric.p50Ms);
  if (metric.lastMs !== null && metric.lastMs !== undefined && Number.isFinite(metric.lastMs) && metric.lastMs >= 0) return Math.round(metric.lastMs);
  return null;
}
function resolveActiveModel(settings, kind) {
  const models = (settings.models || []).filter((model) => model.kind === kind);
  const chosenKey = settings.choices && settings.choices[kind];
  const defaultKey = settings.defaults && settings.defaults[kind];
  return models.find((model) => model.key === chosenKey && model.enabled !== false)
    || models.find((model) => model.key === defaultKey && model.enabled !== false)
    || models.find((model) => model.enabled !== false)
    || models[0]
    || null;
}
function evaluateModelStatus(kind, model, metrics) {
  if (!model || model.enabled === false) {
    return { level: 'red', badge: '🔴 Не работает — переключите', latencyText: '—' };
  }
  if (kind === 'speech') {
    const speech = (metrics && metrics.speech) || {};
    const ms = extractLatencyMs(speech.firstWord) ?? extractLatencyMs(speech.silenceToFinal);
    const unavailable = speech.connection === 'unavailable' || speech.connection === 'Недоступна'
      || (speech.firstWord && speech.firstWord.status === 'unavailable');
    if (unavailable) return { level: 'red', badge: '🔴 Не работает — переключите', latencyText: '—' };
    if (ms !== null && ms > 3000) return { level: 'red', badge: '🔴 Не работает — переключите', latencyText: ms + ' мс' };
    if (ms !== null && ms >= 1200) return { level: 'yellow', badge: '🟡 Задержка', latencyText: ms + ' мс' };
    return { level: 'green', badge: '🟢 Работает', latencyText: ms !== null ? ms + ' мс' : '—' };
  }
  const perModel = (metrics && metrics.models && metrics.models[model.key]) || {};
  const ttftMs = extractLatencyMs(perModel.ttft);
  const rttMs = extractLatencyMs(perModel.apiRtt);
  const ms = ttftMs ?? rttMs;
  const unavailable = (perModel.ttft && perModel.ttft.status === 'unavailable')
    || (perModel.apiRtt && perModel.apiRtt.status === 'unavailable');
  if (unavailable) return { level: 'red', badge: '🔴 Не работает — переключите', latencyText: '—' };
  if (ms !== null && ms > 10000) return { level: 'red', badge: '🔴 Не работает — переключите', latencyText: ms + ' мс' };
  if (ms !== null && ms >= 4500) return { level: 'yellow', badge: '🟡 Задержка', latencyText: ms + ' мс' };
  return { level: 'green', badge: '🟢 Работает', latencyText: ms !== null ? ms + ' мс' : '—' };
}
function renderModelLatency(settings) {
  const root = byId('model-latency-list');
  root.replaceChildren();
  const metrics = settings.latency || {};
  for (const kind of ['speech', 'text', 'vision']) {
    const activeModel = resolveActiveModel(settings, kind);
    const status = evaluateModelStatus(kind, activeModel, metrics);
    const card = document.createElement('div');
    card.className = 'status-card';
    card.dataset.status = status.level;
    const title = document.createElement('h3');
    title.className = 'status-card-title';
    title.textContent = modelLabels[kind];
    const rows = document.createElement('dl');
    rows.className = 'status-rows';
    const addRow = (labelText, valueNode) => {
      const row = document.createElement('div');
      row.className = 'status-row';
      const dt = document.createElement('dt');
      dt.textContent = labelText;
      const dd = document.createElement('dd');
      if (typeof valueNode === 'string') dd.textContent = valueNode;
      else dd.append(valueNode);
      row.append(dt, dd);
      rows.append(row);
    };
    const pill = document.createElement('span');
    pill.className = 'status-pill status-' + status.level;
    pill.textContent = status.badge;
    addRow('Сервер', 'Европа');
    addRow('Светофор', pill);
    addRow('Задержка', status.latencyText);
    addRow('Модель', cleanModelName(activeModel));
    card.append(title, rows);
    root.append(card);
  }
  byId('model-latency-status').textContent = metrics.updatedAt ? 'Обновлено: ' + new Date(metrics.updatedAt).toLocaleTimeString('ru-RU') : 'Статус проверен';
}
function scheduleLatencyPoll() {
  if (latencyPollTimer) clearTimeout(latencyPollTimer);
  if (byId('settings').hidden || !email) { latencyPollTimer = 0; return; }
  latencyPollTimer = setTimeout(async () => {
    if (latencyRequest) { scheduleLatencyPoll(); return; }
    latencyRequest = true;
    const request = ++latencyRequestGeneration;
    const session = sessionVersion;
    const currentView = viewVersion;
    try {
      const settings = await api('/settings');
      if (request === latencyRequestGeneration && session === sessionVersion && currentView === viewVersion && !byId('settings').hidden) {
        renderModelLatency(settings);
        latencyPollBackoff = 15_000;
      }
    } catch (error) {
      if (request === latencyRequestGeneration) {
        if (error.status === 401) signedOut('Сессия закончилась. Войдите снова.');
        else latencyPollBackoff = Math.min(120_000, Math.max(15_000, latencyPollBackoff * 2));
      }
    } finally { if (request === latencyRequestGeneration) latencyRequest = false; scheduleLatencyPoll(); }
  }, latencyPollBackoff);
}
async function refreshModelLatency() {
  if (latencyRequest || byId('settings').hidden) return;
  latencyRequest = true;
  const request = ++latencyRequestGeneration;
  const session = sessionVersion;
  const currentView = viewVersion;
  byId('model-latency-status').textContent = 'Обновляем кэшированные данные…';
  try {
    const settings = await api('/settings');
    if (request === latencyRequestGeneration && session === sessionVersion && currentView === viewVersion && !byId('settings').hidden) {
      renderModelLatency(settings);
      latencyPollBackoff = 15_000;
    }
  } catch (error) {
    if (request === latencyRequestGeneration) {
      if (error.status === 401) signedOut('Сессия закончилась. Войдите снова.');
      else byId('model-latency-status').textContent = 'Не удалось обновить задержки';
    }
  } finally { if (request === latencyRequestGeneration) latencyRequest = false; scheduleLatencyPoll(); }
}
function renderPasswordStatus(configured) {
  byId('account-password-status').textContent = configured
    ? 'Пароль задан. Вы можете входить в десктопное приложение по почте и паролю.'
    : 'Пароль не задан. Задайте пароль ниже, чтобы входить в десктопное приложение без кода из письма.';
  byId('account-password-delete').hidden = !configured;
}
async function loadSettings() {
  view('settings');
  const renderVersion = viewVersion;
  const [settingsSnapshot, { contexts }, accessSnapshot, documentsSnapshot] = await Promise.all([
    api('/settings'),
    api('/settings/contexts'),
    api('/account/access').catch(() => null),
    api('/documents').catch(() => null),
  ]);
  const { choices, defaults = {}, models, reconciliationNotices = [] } = settingsSnapshot;
  if (renderVersion !== viewVersion || byId('settings').hidden) return;
  lastSettingsSnapshot = settingsSnapshot;
  if (documentsSnapshot) {
    documentRows = documentsSnapshot.documents || [];
    if (documentsSnapshot.semantic) semanticSettings = documentsSnapshot.semantic;
    if (documentsSnapshot.usage) documentUsage = documentsSnapshot.usage;
    if (documentsSnapshot.latencyImpact) serverLatencyImpact = documentsSnapshot.latencyImpact;
  }
  if (accessSnapshot) renderPasswordStatus(Boolean(accessSnapshot.passwordConfigured));
  else {
    byId('account-password-status').textContent = 'Не удалось проверить статус пароля.';
    byId('account-password-delete').hidden = true;
  }
  byId('account-password-input').value = '';
  contextRows = contexts;
  // The same authenticated settings response carries only sanitized aggregate metrics.
  renderModelLatency(settingsSnapshot);
  const reconcileBanner = byId('model-reconciliation-notice');
  if (Array.isArray(reconciliationNotices) && reconciliationNotices.length) {
    const parts = reconciliationNotices.map((item) => {
      const kindTitle = modelLabels[item.kind] || item.kind;
      const fallbackModel = models.find((m) => m.key === item.fallbackKey);
      const fallbackTitle = fallbackModel ? cleanModelName(fallbackModel) : (item.fallbackKey || 'не задана');
      return kindTitle + ': прежний выбор стал недоступен — для следующих встреч действует профиль по умолчанию (' + fallbackTitle + ')';
    });
    reconcileBanner.textContent = parts.join('. ') + '. Текущая встреча не меняется.';
    reconcileBanner.hidden = false;
  } else {
    reconcileBanner.textContent = '';
    reconcileBanner.hidden = true;
  }
  renderContextList();
  const forms = Object.entries(modelLabels).map(([kind, title]) => {
    const form = document.createElement('form');
    const label = document.createElement('label');
    const select = document.createElement('select');
    const button = document.createElement('button');
    select.id = 'model-' + kind;
    label.htmlFor = select.id;
    label.textContent = title;
    const optionList = models.filter((model) => model.kind === kind);
    const options = optionList.slice().sort((a, b) => {
      const left = settingsSnapshot.latency && settingsSnapshot.latency.models && settingsSnapshot.latency.models[a.key] && settingsSnapshot.latency.models[a.key].ttft;
      const right = settingsSnapshot.latency && settingsSnapshot.latency.models && settingsSnapshot.latency.models[b.key] && settingsSnapshot.latency.models[b.key].ttft;
      const lv = left && !left.stale && left.status !== 'stale' && Number.isFinite(left.p50Ms) ? left.p50Ms : null;
      const rv = right && !right.stale && right.status !== 'stale' && Number.isFinite(right.p50Ms) ? right.p50Ms : null;
      if (lv === null && rv !== null) return 1;
      if (rv === null && lv !== null) return -1;
      return lv === null ? a.title.localeCompare(b.title, 'ru') : lv - rv;
    });
    const available = options.some((model) => model.key === choices[kind] && model.enabled !== false);
    const defaultModel = options.find((model) => model.key === defaults[kind] && model.enabled !== false);
    const effective = available ? choices[kind] : defaultModel?.key ?? '';
    const status = document.createElement('p');
    const showSelection = (key, explicit) => {
      const model = options.find((option) => option.key === key);
      const prefix = choices[kind] && !available && !explicit ? 'Прежний выбор недоступен. ' : '';
      status.textContent = prefix + (model
        ? (explicit ? 'Выбрана: ' : 'По умолчанию: ') + cleanModelName(model) : 'Модель по умолчанию недоступна');
    };
    select.add(new Option('Выберите модель', ''));
    select.options[0].disabled = true;
    for (const model of options) {
      const perModel = settingsSnapshot.latency && settingsSnapshot.latency.models && settingsSnapshot.latency.models[model.key] || {};
      const ms = extractLatencyMs(perModel.ttft) ?? extractLatencyMs(perModel.apiRtt);
      const latencySuffix = ms !== null ? ' · ' + ms + ' мс' : '';
      const option = new Option(cleanModelName(model) + latencySuffix + (model.enabled === false ? ' · Недоступна' : ''), model.key);
      option.disabled = model.enabled === false;
      select.add(option);
    }
    select.value = effective;
    const enabledProfiles = options.filter((model) => model.enabled !== false);
    const lockedSpeech = kind === 'speech' && enabledProfiles.length === 1 && (enabledProfiles[0].features || []).includes('fixed-delay-80ms');
    select.disabled = Boolean(lockedSpeech);
    showSelection(effective, available);
    select.required = true;
    button.textContent = 'Сохранить выбор';
    button.disabled = options.length === 0 || !enabledProfiles.length;
    button.hidden = Boolean(lockedSpeech);
    form.onsubmit = (event) => {
      event.preventDefault();
      const key = select.value;
      const renderVersion = viewVersion;
      run(async () => {
        await api('/settings/model', 'PUT', { kind, key });
        if (renderVersion !== viewVersion || byId('settings').hidden) return;
        settingsSnapshot.choices = { ...(settingsSnapshot.choices || {}), [kind]: key };
        lastSettingsSnapshot = settingsSnapshot;
        renderModelLatency(settingsSnapshot);
        updateContextLatencyUi();
        showSelection(key, true);
        reset.hidden = lockedSpeech || kind === 'speech';
        notice('Модель сохранена для следующих встреч.');
      }, button);
    };
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = 'По умолчанию';
    reset.hidden = lockedSpeech || kind === 'speech' || !available;
    reset.onclick = () => {
      const renderVersion = viewVersion;
      run(async () => {
        await api('/settings/model', 'PUT', { kind, key: null });
        if (renderVersion !== viewVersion || byId('settings').hidden) return;
        settingsSnapshot.choices = { ...(settingsSnapshot.choices || {}), [kind]: null };
        lastSettingsSnapshot = settingsSnapshot;
        renderModelLatency(settingsSnapshot);
        updateContextLatencyUi();
        select.value = defaultModel?.key ?? '';
        reset.hidden = true;
        showSelection(select.value, false);
        notice('Восстановлен профиль по умолчанию для следующих встреч.');
      }, reset);
    };
    form.append(label, select, button, reset, status);
    return form;
  });
  byId('model-forms').replaceChildren(...forms);
  byId('context-create').focus();
  latencyPollBackoff = 15_000;
  scheduleLatencyPoll();
}

byId('open-settings').onclick = () => run(loadSettings, byId('open-settings'));
byId('refresh-model-latency').onclick = () => void refreshModelLatency();
byId('account-password-form').onsubmit = (event) => {
  event.preventDefault();
  const input = byId('account-password-input');
  const password = input.value;
  if (password.length < 12 || password.length > 128) {
    notice('Пароль должен содержать от 12 до 128 символов.');
    input.focus();
    return;
  }
  const renderVersion = viewVersion;
  input.value = '';
  run(async () => {
    const result = await api('/account/password', 'PUT', { password });
    if (renderVersion !== viewVersion || byId('settings').hidden) return;
    renderPasswordStatus(Boolean(result.passwordConfigured));
    notice('Пароль сохранён. Сессии на других устройствах отозваны.');
  }, byId('account-password-save'));
};
byId('account-password-delete').onclick = () => {
  const renderVersion = viewVersion;
  byId('account-password-input').value = '';
  run(async () => {
    const result = await api('/account/password', 'DELETE');
    if (renderVersion !== viewVersion || byId('settings').hidden) return;
    renderPasswordStatus(Boolean(result.passwordConfigured));
    notice('Пароль удалён. Сессии на других устройствах отозваны.');
  }, byId('account-password-delete'));
};
byId('context-form').onsubmit = (event) => {
  event.preventDefault();
  const title = byId('context-name').value.trim();
  const text = byId('context-text').value;
  const terms = byId('context-terms').value.split('\n').map((term) => term.trim()).filter(Boolean);
  const renderVersion = viewVersion;
  run(async () => {
    const body = { title, text, terms };
    const result = editingContextId
      ? await api('/settings/contexts/' + encodeURIComponent(editingContextId), 'PUT', body)
      : await api('/settings/contexts', 'POST', body);
    if (renderVersion !== viewVersion || byId('settings').hidden) return;
    contextRows = contextRows.filter((item) => item.id !== result.context.id).concat(result.context);
    contextBaseline = JSON.stringify({ title: result.context.title, text: result.context.text, terms: result.context.terms });
    editingContextId = result.context.id;
    renderContextList();
    showContextEditor(result.context);
    notice('Контекст сохранён для следующих встреч. Активный контекст не менялся.');
  }, event.submitter);
};

function contextEditorValue() {
  return JSON.stringify({ title: byId('context-name').value.trim(), text: byId('context-text').value,
    terms: byId('context-terms').value.split('\n').map((term) => term.trim()).filter(Boolean) });
}
function contextDirty() { return !byId('context-form').hidden && contextEditorValue() !== contextBaseline; }
function confirmContextDiscard() { return !contextDirty() || window.confirm('Отбросить несохранённые изменения контекста?'); }
function showContextEditor(context = null) {
  editingContextId = context?.id ?? null;
  byId('context-editor-title').textContent = context ? 'Редактировать контекст' : 'Новый контекст';
  byId('context-name').value = context?.title ?? '';
  byId('context-text').value = context?.text ?? '';
  byId('context-terms').value = context?.terms?.join('\n') ?? '';
  contextBaseline = context ? JSON.stringify({ title: context.title, text: context.text, terms: context.terms }) : JSON.stringify({ title: '', text: '', terms: [] });
  byId('context-form').hidden = false;
  byId('context-create').hidden = true;
  updateContextLatencyUi();
  byId('context-name').focus();
}
function renderContextList() {
  const rows = contextRows.map((context) => {
    const item = document.createElement('li');
    const title = document.createElement('strong'); title.textContent = context.title + (context.active ? ' · Активный' : ''); item.append(title);
    const actions = document.createElement('div'); actions.className = 'actions';
    const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'secondary'; edit.textContent = 'Изменить';
    edit.onclick = () => { if (confirmContextDiscard()) showContextEditor(context); };
    actions.append(edit);
    if (!context.active) {
      const activate = document.createElement('button'); activate.type = 'button'; activate.className = 'secondary'; activate.textContent = 'Сделать активным';
      activate.onclick = () => run(async () => {
        if (!confirmContextDiscard()) return;
        const renderVersion = viewVersion;
        const result = await api('/settings/contexts/' + encodeURIComponent(context.id) + '/activate', 'POST', {});
        if (renderVersion !== viewVersion || byId('settings').hidden) return;
        contextRows = result.contexts; byId('context-form').hidden = true; byId('context-create').hidden = false; renderContextList();
        notice('Активный контекст изменён для следующих встреч.');
      }, activate);
      actions.append(activate);
    }
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'secondary'; remove.textContent = 'Удалить';
    remove.onclick = () => run(async () => {
      if (!window.confirm('Удалить контекст «' + context.title + '»? Это действие нельзя отменить.')) return;
      const renderVersion = viewVersion;
      await api('/settings/contexts/' + encodeURIComponent(context.id), 'DELETE');
      if (renderVersion !== viewVersion || byId('settings').hidden) return;
      contextRows = contextRows.filter((item) => item.id !== context.id);
      if (editingContextId === context.id) { byId('context-form').hidden = true; byId('context-create').hidden = false; }
      renderContextList(); notice('Контекст удалён.');
    }, remove);
    actions.append(remove); item.append(actions); return item;
  });
  byId('context-list').replaceChildren(...rows);
  byId('context-empty').hidden = contextRows.length > 0;
}
byId('context-text').oninput = () => updateContextLatencyUi();
byId('context-create').onclick = () => { if (confirmContextDiscard()) showContextEditor(); };
byId('context-cancel').onclick = () => {
  if (!confirmContextDiscard()) return;
  byId('context-form').reset(); byId('context-form').hidden = true; byId('context-create').hidden = false;
  editingContextId = null; contextBaseline = ''; byId('context-create').focus();
};

const documentLabels = { pending: 'Индексируется', ready: 'Готов к поиску', failed: 'Не удалось извлечь текст' };
const semanticStateLabels = {
  not_requested: 'Семантика: не запрошена',
  pending: 'Семантика: в очереди',
  processing: 'Семантика: индексируется',
  ready: 'Семантика: готова',
  failed: 'Семантика: ошибка',
};
const semanticErrorLabels = {
  embedding_disabled: 'провайдер отключён',
  embedding_budget_exceeded: 'исчерпан дневной лимит',
  embedding_timeout: 'истёк таймаут запроса',
  embedding_auth_failed: 'ошибка авторизации провайдера',
  embedding_rate_limited: 'превышен лимит запросов провайдера',
  embedding_invalid_response: 'некорректный ответ провайдера',
  embedding_transient: 'временная ошибка провайдера',
  lease_expired: 'прервано по таймауту обработки',
  incomplete_embeddings: 'не все фрагменты проиндексированы',
  no_fragments: 'нет фрагментов для индексации',
};
const searchModeLabels = {
  semantic: 'Режим поиска: семантический',
  hybrid: 'Режим поиска: гибридный (семантика + текст)',
  lexical: 'Режим поиска: только текстовый (лексический)',
};
const ragLevelMeta = {
  low: { label: 'Минимальное влияние', pillClass: 'status-green' },
  medium: { label: 'Умеренное влияние', pillClass: 'status-yellow' },
  high: { label: 'Заметное влияние', pillClass: 'status-red' },
};
let documentPollTimer = 0;

function formatLatencyDelta(ms) {
  if (ms >= 1000) return '+' + (ms / 1000).toFixed(1) + ' с';
  return '+' + ms + ' мс';
}
function formatLatencyDuration(ms) {
  if (ms >= 1000) return (ms / 1000).toFixed(1) + ' с';
  return ms + ' мс';
}
function formatFileSize(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
  return (bytes / (1024 * 1024)).toFixed(2) + ' МБ';
}
function estimateRagLatencyImpactClient(input) {
  const readyDocuments = Math.max(0, Math.floor(Number.isFinite(input.readyDocuments) ? input.readyDocuments : 0));
  const readyFragments = Math.max(0, Math.floor(Number.isFinite(input.readyFragments) ? input.readyFragments : 0));
  const readyChars = Math.max(0, Math.floor(Number.isFinite(input.readyChars) ? input.readyChars : 0));
  const rawContextChars = Math.max(0, Math.floor(Number.isFinite(input.contextChars) ? input.contextChars : 0));
  const searchOverheadMs = readyDocuments === 0 ? 0 : (input.semanticEnabled ? 55 : 15);
  const effectiveRagChars = readyDocuments === 0
    ? 0
    : Math.min(readyChars, Math.min(readyFragments, 4) * 1200, 4800);
  const effectiveContextChars = Math.max(0, Math.min(rawContextChars, 20000));
  const totalChars = effectiveContextChars + effectiveRagChars;
  const estimatedPromptTokens = Math.round(totalChars / 3.5);
  const prefillOverheadMs = Math.round((totalChars / 1000) * 35);
  const addedLatencyMs = searchOverheadMs + prefillOverheadMs;
  const level = addedLatencyMs < 250 ? 'low' : addedLatencyMs <= 600 ? 'medium' : 'high';
  const baseTtftMs = input.baseTtftMs !== null && input.baseTtftMs !== undefined && Number.isFinite(input.baseTtftMs) && input.baseTtftMs >= 0
    ? Math.round(input.baseTtftMs)
    : null;
  return {
    searchOverheadMs,
    effectiveRagChars,
    effectiveContextChars,
    estimatedPromptTokens,
    prefillOverheadMs,
    addedLatencyMs,
    level,
    levelLabel: ragLevelMeta[level].label,
    totalEstimatedTtftMs: baseTtftMs !== null ? baseTtftMs + addedLatencyMs : null,
  };
}
function getActiveTextModelTtftMs() {
  if (!lastSettingsSnapshot) return null;
  const model = resolveActiveModel(lastSettingsSnapshot, 'text');
  if (!model) return null;
  const perModel = lastSettingsSnapshot.latency && lastSettingsSnapshot.latency.models && lastSettingsSnapshot.latency.models[model.key];
  const measured = perModel ? extractLatencyMs(perModel.ttft) : null;
  if (measured !== null) return measured;
  if (Number.isFinite(model.medianFirstTokenMs) && model.medianFirstTokenMs >= 0) return Math.round(model.medianFirstTokenMs);
  return null;
}
function getReadyDocumentStats() {
  const ready = documentRows.filter((doc) => doc.state === 'ready');
  return {
    readyDocuments: ready.length,
    readyFragments: ready.reduce((sum, doc) => sum + (Number(doc.fragmentCount) || 0), 0),
    readyChars: ready.reduce((sum, doc) => sum + (Number(doc.charCount) || 0), 0),
  };
}
function getActiveContextChars() {
  const active = contextRows.find((item) => item.active);
  if (active && typeof active.text === 'string') return active.text.length;
  if (serverLatencyImpact && Number.isFinite(serverLatencyImpact.effectiveContextChars)) {
    return serverLatencyImpact.effectiveContextChars;
  }
  return 0;
}
function renderRagLatencyCard(containerId, contextChars) {
  const container = byId(containerId);
  if (!container) return;
  const stats = getReadyDocumentStats();
  const semanticActive = Boolean(semanticSettings.enabled && semanticSettings.providerEnabled);
  const baseTtftMs = getActiveTextModelTtftMs();
  const estimate = estimateRagLatencyImpactClient({
    contextChars,
    readyDocuments: stats.readyDocuments,
    readyFragments: stats.readyFragments,
    readyChars: stats.readyChars,
    semanticEnabled: semanticActive,
    baseTtftMs,
  });
  const levelInfo = ragLevelMeta[estimate.level] || ragLevelMeta.low;

  const head = document.createElement('div');
  head.className = 'rag-latency-head';
  const title = document.createElement('span');
  title.className = 'rag-latency-title';
  title.textContent = 'Влияние контекста и документов на задержку ответа';
  const right = document.createElement('div');
  right.className = 'rag-latency-right';
  const badge = document.createElement('span');
  badge.className = 'status-pill ' + levelInfo.pillClass;
  badge.textContent = estimate.levelLabel;
  const delta = document.createElement('span');
  delta.className = 'rag-latency-delta';
  delta.textContent = formatLatencyDelta(estimate.addedLatencyMs);
  right.append(badge, delta);
  head.append(title, right);

  const searchModeNote = stats.readyDocuments === 0
    ? 'нет готовых документов'
    : (semanticActive ? 'гибридный/семантический' : 'лексический');
  const detail = document.createElement('p');
  detail.className = 'rag-latency-meta';
  detail.textContent = 'Поиск по документам: +' + estimate.searchOverheadMs + ' мс (' + searchModeNote + ')' +
    ' · В промпт: контекст ' + estimate.effectiveContextChars.toLocaleString('ru-RU') + ' симв. + RAG ' +
    estimate.effectiveRagChars.toLocaleString('ru-RU') + ' симв. (~' +
    estimate.estimatedPromptTokens.toLocaleString('ru-RU') + ' токенов, prefill +' + estimate.prefillOverheadMs + ' мс)';

  const nodes = [head, detail];
  if (estimate.totalEstimatedTtftMs !== null && baseTtftMs !== null) {
    const total = document.createElement('p');
    total.className = 'rag-latency-meta';
    total.textContent = 'Ориентир первого токена (TTFT): модель ' + formatLatencyDuration(baseTtftMs) +
      ' + добавка ' + formatLatencyDelta(estimate.addedLatencyMs) +
      ' ≈ ' + formatLatencyDuration(estimate.totalEstimatedTtftMs);
    nodes.push(total);
  }
  container.replaceChildren(...nodes);
}
function updateContextLatencyUi() {
  const textarea = byId('context-text');
  if (!textarea) return;
  const len = textarea.value.length;
  const counter = byId('context-char-count');
  if (counter) counter.textContent = len.toLocaleString('ru-RU') + ' / 20 000 символов';
  renderRagLatencyCard('context-latency-impact', len);
}
function updateDocumentsLatencyUi() {
  renderRagLatencyCard('documents-latency-impact', getActiveContextChars());
}
function renderDocumentsQuota() {
  const el = byId('documents-quota');
  if (!el) return;
  const usedDocs = documentUsage ? documentUsage.usedDocuments : documentRows.length;
  const maxDocs = documentUsage ? documentUsage.maxDocuments : 100;
  const usedFrags = documentUsage
    ? documentUsage.usedFragments
    : documentRows.reduce((sum, doc) => sum + (Number(doc.fragmentCount) || 0), 0);
  const maxFrags = documentUsage ? documentUsage.maxFragments : 2000;
  const formats = (documentUsage && Array.isArray(documentUsage.supportedFormats) ? documentUsage.supportedFormats : SUPPORTED_CLIENT_FORMATS)
    .map((fmt) => '.' + fmt)
    .join(', ');
  el.textContent = 'Документов: ' + usedDocs + ' / ' + maxDocs +
    ' · Фрагментов: ' + usedFrags + ' / ' + maxFrags +
    ' · Форматы: ' + formats + ' (до 2 МБ)';
}

function renderSemanticSettings() {
  const status = byId('semantic-status');
  const enableBtn = byId('semantic-enable');
  const revokeBtn = byId('semantic-revoke');
  if (!semanticSettings.providerEnabled) {
    status.textContent = 'Серверный провайдер эмбеддингов отключён — используется только текстовый (лексический) поиск. Согласие пользователя: ' +
      (semanticSettings.enabled ? 'включено' : 'выключено') + '.';
  } else if (semanticSettings.enabled) {
    status.textContent = 'Семантический поиск включён' + (semanticSettings.modelKey ? ' · модель: ' + semanticSettings.modelKey : '') +
      '. Готовые документы ставятся в очередь семантической индексации.';
  } else {
    status.textContent = 'Семантический поиск выключен — используется текстовый (лексический) поиск. Включите согласие, чтобы индексировать документы для семантического поиска.';
  }
  enableBtn.hidden = semanticSettings.enabled;
  revokeBtn.hidden = !semanticSettings.enabled;
}
function scheduleDocumentPoll(requestSession, renderVersion) {
  if (documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (requestSession !== sessionVersion || renderVersion !== viewVersion || byId('documents').hidden) return;
  if (documentPollCount >= DOCUMENT_POLL_MAX_ATTEMPTS) return;
  const delayMs = Math.min(6000, 1500 + documentPollCount * 250);
  documentPollTimer = window.setTimeout(async () => {
    documentPollTimer = 0;
    if (requestSession !== sessionVersion || renderVersion !== viewVersion || byId('documents').hidden) return;
    if (pending) {
      scheduleDocumentPoll(requestSession, renderVersion);
      return;
    }
    documentPollCount++;
    try {
      await loadDocuments(true);
    } catch (error) {
      if (requestSession !== sessionVersion) return;
      if (error && error.status === 401) signedOut('Сессия закончилась. Войдите снова.');
      else if (renderVersion === viewVersion && !byId('documents').hidden) {
        scheduleDocumentPoll(requestSession, renderVersion);
      }
    }
  }, delayMs);
}
async function loadDocuments(poll = false) {
  if (documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (!poll) {
    documentPollCount = 0;
    view('documents');
  }
  const renderVersion = viewVersion;
  const requestSession = sessionVersion;
  const payload = await api('/documents');
  if (renderVersion !== viewVersion || requestSession !== sessionVersion || byId('documents').hidden) return;
  const documents = payload.documents || [];
  if (payload.semantic) semanticSettings = payload.semantic;
  if (payload.usage) documentUsage = payload.usage;
  if (payload.latencyImpact) serverLatencyImpact = payload.latencyImpact;
  renderSemanticSettings();
  documentRows = documents;
  renderDocumentsQuota();
  updateDocumentsLatencyUi();
  const rows = documents.map((doc) => {
    const item = document.createElement('li');
    item.className = 'doc-item';

    const head = document.createElement('div');
    head.className = 'doc-item-head';
    const title = document.createElement('span');
    title.className = 'doc-item-title';
    title.textContent = doc.name;
    const badges = document.createElement('div');
    badges.className = 'doc-item-badges';

    if (doc.format) {
      const fmtBadge = document.createElement('span');
      fmtBadge.className = 'doc-format-badge';
      fmtBadge.textContent = '.' + doc.format;
      badges.append(fmtBadge);
    }

    const extractPill = document.createElement('span');
    extractPill.className = 'status-pill ' + (doc.state === 'ready' ? 'status-green' : doc.state === 'failed' ? 'status-red' : 'status-yellow');
    extractPill.textContent = documentLabels[doc.state] || 'Статус неизвестен';
    badges.append(extractPill);

    const semState = doc.semanticState || 'not_requested';
    const semanticLabel = semanticStateLabels[semState] || 'Семантика: неизвестно';
    const semPill = document.createElement('span');
    semPill.className = 'status-pill ' + (semState === 'ready' ? 'status-green' : semState === 'failed' ? 'status-red' : semState === 'pending' || semState === 'processing' ? 'status-yellow' : 'doc-format-badge');
    const errorNote = semState === 'failed' && doc.semanticError
      ? ' — ' + (semanticErrorLabels[doc.semanticError] || 'ошибка индексации')
      : '';
    semPill.textContent = semanticLabel + errorNote;
    badges.append(semPill);

    head.append(title, badges);
    item.append(head);

    const metaParts = [];
    const sizeText = formatFileSize(doc.sizeBytes);
    if (sizeText) metaParts.push(sizeText);
    if (Number(doc.fragmentCount) > 0) {
      metaParts.push('Фрагментов: ' + doc.fragmentCount);
    }
    if (Number(doc.charCount) > 0) {
      metaParts.push(Number(doc.charCount).toLocaleString('ru-RU') + ' симв.');
    }
    if (doc.semanticModelKey) {
      metaParts.push('Модель: ' + doc.semanticModelKey);
    }
    if (metaParts.length > 0) {
      const meta = document.createElement('p');
      meta.className = 'doc-item-meta';
      meta.textContent = metaParts.join(' · ');
      item.append(meta);
    }

    if (doc.state === 'failed') {
      const err = document.createElement('p');
      err.className = 'doc-item-error';
      err.textContent = doc.errorMessage || 'Не удалось извлечь текст — удалите и загрузите файл ещё раз';
      item.append(err);
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    if (doc.state === 'ready' && semanticSettings.enabled && semanticSettings.providerEnabled && doc.semanticState !== 'processing') {
      const reindex = document.createElement('button');
      reindex.type = 'button';
      reindex.className = 'secondary';
      reindex.textContent = doc.semanticState === 'failed' ? 'Повторить семантику' : 'Переиндексировать';
      reindex.onclick = () => run(async () => {
        const currentView = viewVersion;
        await api('/documents/' + encodeURIComponent(doc.id) + '/reindex', 'POST', {});
        if (currentView !== viewVersion || byId('documents').hidden) return;
        notice('Документ поставлен в очередь семантической индексации.');
        await loadDocuments();
      }, reindex);
      actions.append(reindex);
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Удалить «' + doc.name + '»';
    remove.onclick = () => run(async () => {
      if (!window.confirm('Удалить документ «' + doc.name + '»?')) return;
      const currentView = viewVersion;
      await api('/documents/' + encodeURIComponent(doc.id), 'DELETE');
      if (currentView !== viewVersion || byId('documents').hidden) return;
      byId('search-results').replaceChildren();
      byId('search-mode').textContent = '';
      await loadDocuments();
    }, remove);
    actions.append(remove);
    item.append(actions);
    return item;
  });
  byId('document-list').replaceChildren(...rows);
  const indexing = documents.some((doc) => doc.state === 'pending' || doc.semanticState === 'pending' || doc.semanticState === 'processing');
  byId('documents-empty').hidden = documents.some((doc) => doc.state === 'ready');
  if (indexing && documentPollCount < DOCUMENT_POLL_MAX_ATTEMPTS) {
    scheduleDocumentPoll(requestSession, renderVersion);
  }
}

byId('semantic-enable').onclick = () => run(async () => {
  const renderVersion = viewVersion;
  const result = await api('/documents/semantic-settings', 'POST', { enabled: true, enqueueExisting: true });
  if (renderVersion !== viewVersion || byId('documents').hidden) return;
  semanticSettings = {
    enabled: Boolean(result.enabled),
    providerEnabled: Boolean(result.providerEnabled),
    modelKey: result.modelKey ?? null,
    updatedAt: result.updatedAt ?? null,
  };
  renderSemanticSettings();
  updateDocumentsLatencyUi();
  notice('Согласие на семантический поиск сохранено.' + (result.queuedDocuments ? ' В очередь поставлено документов: ' + result.queuedDocuments + '.' : ''));
  await loadDocuments();
}, byId('semantic-enable'));

byId('semantic-revoke').onclick = () => run(async () => {
  if (!window.confirm('Отозвать согласие и удалить сохранённые семантические векторы? Уже переданные ранее внешнему провайдеру фрагменты отозвать невозможно.')) return;
  const renderVersion = viewVersion;
  const result = await api('/documents/semantic-settings', 'POST', { enabled: false });
  if (renderVersion !== viewVersion || byId('documents').hidden) return;
  semanticSettings = {
    enabled: Boolean(result.enabled),
    providerEnabled: Boolean(result.providerEnabled),
    modelKey: result.modelKey ?? null,
    updatedAt: result.updatedAt ?? null,
  };
  renderSemanticSettings();
  updateDocumentsLatencyUi();
  byId('search-results').replaceChildren();
  byId('search-mode').textContent = '';
  notice('Согласие отозвано; сохранённые векторы и кэш удалены. Уже отправленные ранее данные нельзя отозвать у внешнего провайдера.');
  await loadDocuments();
}, byId('semantic-revoke'));

function resolveClientFormat(fileName) {
  const parts = String(fileName || '').split('.');
  if (parts.length < 2) return '';
  const ext = parts.pop().toLowerCase();
  return ext === 'markdown' ? 'md' : ext;
}
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(file);
  });
}
function uploadDocumentFiles(fileList, submitter) {
  const files = Array.from(fileList || []);
  if (!files.length || pending) return;
  const valid = [];
  const rejected = [];
  for (const file of files) {
    const format = resolveClientFormat(file.name);
    if (!SUPPORTED_CLIENT_FORMATS.includes(format)) {
      rejected.push(file.name + ' (неподдерживаемый формат)');
      continue;
    }
    if (!file.size || file.size > MAX_CLIENT_DOCUMENT_BYTES) {
      rejected.push(file.name + ' (файл пуст или больше 2 МБ)');
      continue;
    }
    valid.push({ file, format });
  }
  if (!valid.length) {
    notice('Выберите непустой TXT, Markdown, PDF или DOCX размером до 2 МБ. Отклонено: ' + rejected.join(', '));
    return;
  }
  run(async () => {
    const renderVersion = viewVersion;
    const requestSession = sessionVersion;
    const progressEl = byId('upload-progress');
    progressEl.hidden = false;
    let uploadedCount = 0;
    let duplicateCount = 0;
    const failedNames = [];
    try {
      for (let i = 0; i < valid.length; i++) {
        const item = valid[i];
        progressEl.textContent = 'Загрузка ' + (i + 1) + ' из ' + valid.length + ': ' + item.file.name + '…';
        try {
          const content = await readFileBase64(item.file);
          const response = await api('/documents', 'POST', { name: item.file.name, format: item.format, content });
          if (renderVersion !== viewVersion || requestSession !== sessionVersion || byId('documents').hidden) return;
          if (response && response.document && response.document.duplicate) duplicateCount++;
          else uploadedCount++;
        } catch (err) {
          if (err && err.status === 401) throw err;
          failedNames.push(item.file.name + (err && err.message ? ' (' + err.message + ')' : ''));
        }
      }
    } finally {
      progressEl.textContent = '';
      progressEl.hidden = true;
    }
    if (renderVersion !== viewVersion || requestSession !== sessionVersion || byId('documents').hidden) return;
    byId('upload-form').reset();
    byId('document-dropzone-text').textContent = 'Перетащите файлы сюда или нажмите для выбора';
    await loadDocuments();
    if (requestSession !== sessionVersion || byId('documents').hidden) return;
    const parts = [];
    if (uploadedCount > 0) parts.push('Загружено: ' + uploadedCount);
    if (duplicateCount > 0) parts.push('Дубликатов (уже загружены ранее): ' + duplicateCount);
    if (failedNames.length > 0) parts.push('Ошибки: ' + failedNames.join('; '));
    if (rejected.length > 0) parts.push('Пропущено до отправки: ' + rejected.join('; '));
    notice(parts.join(' · ') || 'Загрузка завершена.');
  }, submitter);
}

const dropzone = byId('document-dropzone');
const fileInput = byId('document-file');
dropzone.onclick = () => fileInput.click();
dropzone.onkeydown = (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInput.click();
  }
};
fileInput.onchange = () => {
  const count = fileInput.files ? fileInput.files.length : 0;
  byId('document-dropzone-text').textContent = count > 0
    ? 'Выбрано файлов: ' + count + ' — нажмите «Загрузить»'
    : 'Перетащите файлы сюда или нажмите для выбора';
};
for (const eventName of ['dragenter', 'dragover']) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.add('dragover');
  });
}
for (const eventName of ['dragleave', 'drop']) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragover');
  });
}
dropzone.addEventListener('drop', (event) => {
  const dropped = event.dataTransfer && event.dataTransfer.files;
  if (dropped && dropped.length > 0) uploadDocumentFiles(dropped, byId('upload-submit'));
});

byId('open-documents').onclick = () => run(loadDocuments, byId('open-documents'));
byId('refresh-documents').onclick = () => run(loadDocuments, byId('refresh-documents'));
byId('documents-back').onclick = () => run(runHistory, byId('documents-back'));
byId('upload-form').onsubmit = (event) => {
  event.preventDefault();
  uploadDocumentFiles(fileInput.files, event.submitter || byId('upload-submit'));
};

byId('search-form').onsubmit = (event) => {
  event.preventDefault();
  const query = byId('document-query').value.trim();
  if (!query || pending) return;
  byId('search-results').replaceChildren();
  byId('search-mode').textContent = '';
  const renderVersion = viewVersion;
  run(async () => {
    const { fragments, results, mode } = await api('/documents/search', 'POST', { query });
    if (renderVersion !== viewVersion || byId('documents').hidden) return;
    byId('search-mode').textContent = searchModeLabels[mode] || searchModeLabels.lexical;
    const ready = documentRows.some((doc) => doc.state === 'ready');
    const matches = Array.isArray(results) ? results : fragments.map((text) => ({ text }));
    const rows = (matches.length ? matches : [ready ? { text: 'Совпадений нет.' } : { text: 'Нет документов, готовых к поиску. Загрузите документ и дождитесь индексации.' }]).map((fragment) => {
      const row = document.createElement('li');
      row.className = 'event-text';
      if (fragment.name) {
        const source = document.createElement('strong'); source.textContent = fragment.name; row.append(source);
      }
      const text = document.createElement('p'); text.textContent = fragment.text; row.append(text);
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
  hhPollGeneration++;
  hhPollCount = 0;
  if (hhPollTimer) { clearTimeout(hhPollTimer); hhPollTimer = 0; }
  for (const id of [
    'application-draft-form', 'application-edit-form', 'application-search-form', 'hh-campaign-form',
    'hh-session-form', 'hh-autopilot-settings-form',
  ]) byId(id).reset();
  for (const id of [
    'application-list', 'application-account', 'application-vacancy', 'application-resume', 'application-edit-resume',
    'application-title', 'application-status', 'application-preview-account', 'application-preview-employer',
    'application-preview-vacancy', 'application-preview-resume', 'application-version', 'application-preview-letter',
    'application-events', 'application-receipt', 'hh-campaign-status',
    'hh-actions-list', 'hh-session-feedback', 'hh-settings-status', 'hh-session-meta', 'hh-user-action-text',
  ]) byId(id).replaceChildren();
  byId('hh-session-status').textContent = 'Сессия hh.ru не подключена';
  byId('hh-job-status').textContent = 'Активных задач нет';
  byId('hh-counter-resumes').textContent = '0 / 3';
  byId('hh-counter-applies').textContent = '0 / 20';
  byId('hh-counter-chats').textContent = '0 / 30';
  byId('hh-user-action-banner').hidden = true;
  byId('hh-session-delete').hidden = true;
  byId('hh-actions-empty').hidden = false;
  byId('application-demo').hidden = true;
  byId('application-demo-disabled').hidden = true;
  byId('open-application-demo').hidden = false;
  byId('open-application-demo').disabled = false;
  byId('open-application-demo').setAttribute('aria-expanded', 'false');
  resetCampaignPreview();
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
    button.textContent = '[Демо] ' + item.vacancy.title + ' · ' + applicationStatusLabels[item.status];
    button.onclick = () => run(() => loadApplicationDetail(item.id), button);
    row.append(button);
    list.append(row);
  }
  applicationCursor = nextCursor;
  byId('application-more').hidden = !nextCursor;
  byId('application-empty').hidden = list.childElementCount > 0;
}

const hhPath = '/hh';
const hhSessionStatusLabels = {
  active: '🟢 Сессия hh.ru активна',
  needs_user_action: '🟠 Требуется проверка на hh.ru (CAPTCHA / вход / 2FA)',
  paused: '⏸ Сессия на паузе',
  invalid: '🔴 Сессия недействительна — загрузите свежий storageState.json',
};
const hhPauseReasonLabels = {
  captcha_required: 'Обнаружена CAPTCHA на hh.ru',
  login_required: 'Требуется повторный вход в аккаунт hh.ru',
  two_factor_required: 'Требуется подтверждение двухфакторной аутентификации (2FA)',
  user_paused: 'Остановлено пользователем',
};
const hhJobTypeLabels = {
  full_cycle: 'Полный цикл (резюме → вакансии → чаты)',
  resume_sync: 'Обновление резюме',
  vacancy_apply: 'Поиск вакансий и отклики',
  chat_reply: 'Ответы рекрутерам в чатах',
};
const hhJobStatusLabels = {
  queued: 'В очереди на выполнение',
  running: 'Выполняется воркером…',
  needs_user_action: 'Ожидает ручной проверки пользователя',
  completed: 'Завершено',
  failed: 'Завершено с ошибкой',
  cancelled: 'Остановлено',
};
const hhActionKindLabels = {
  resume_create: 'Создание резюме',
  resume_update: 'Обновление резюме',
  resume_sync: 'Синхронизация резюме',
  vacancy_apply: 'Отклик на вакансию',
  chat_reply: 'Ответ рекрутеру в чате',
  pause_user_action: 'Пауза: требуется действие пользователя',
};

function safeHhUrl(candidate) {
  if (typeof candidate !== 'string' || !candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' && (parsed.hostname === 'hh.ru' || parsed.hostname.endsWith('.hh.ru'))) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function renderHhState(state, preserveSettingsForm) {
  const { configured, encryptionConfigured, session, settings, dailyCounters, activeJob, actions } = state;

  if (!encryptionConfigured) {
    byId('hh-session-status').textContent = 'Хранилище сессий hh.ru не настроено на сервере (HH_SESSION_ENCRYPTION_KEY)';
  } else if (!session) {
    byId('hh-session-status').textContent = 'Сессия hh.ru не подключена';
  } else {
    byId('hh-session-status').textContent = hhSessionStatusLabels[session.status] || session.status;
  }

  byId('hh-session-meta').textContent = session
    ? 'Домен: ' + session.domain + ' · Cookies: ' + session.cookieCount + ' · Обновлено: ' + date.format(new Date(session.updatedAt))
      + (configured ? '' : ' · Воркер hh-worker не настроен')
    : '';
  byId('hh-session-delete').hidden = !session;

  const needsAction = (session && session.status === 'needs_user_action')
    || (activeJob && activeJob.status === 'needs_user_action');
  byId('hh-user-action-banner').hidden = !needsAction;
  if (needsAction) {
    const reason = (activeJob && activeJob.pauseReason) || (session && session.pauseReason);
    const msg = (activeJob && activeJob.pauseMessage) || (session && session.pauseMessage) || '';
    const prefix = reason && hhPauseReasonLabels[reason] ? hhPauseReasonLabels[reason] + '. ' : '';
    byId('hh-user-action-text').textContent = prefix + msg;
  } else {
    byId('hh-user-action-text').textContent = '';
  }

  if (dailyCounters) {
    byId('hh-counter-resumes').textContent = dailyCounters.resumesUsed + ' / ' + dailyCounters.resumesLimit;
    byId('hh-counter-applies').textContent = dailyCounters.appliesUsed + ' / ' + dailyCounters.appliesLimit;
    byId('hh-counter-chats').textContent = dailyCounters.chatRepliesUsed + ' / ' + dailyCounters.chatRepliesLimit;
  }

  if (settings && !preserveSettingsForm) {
    byId('hh-autopilot-enabled').checked = Boolean(settings.autopilotEnabled);
    byId('hh-target-role').value = settings.targetRole || '';
    byId('hh-search-query').value = settings.searchQuery || '';
    byId('hh-desired-salary').value = settings.desiredSalary !== null && settings.desiredSalary !== undefined
      ? String(settings.desiredSalary)
      : '';
    byId('hh-profile-text').value = settings.profileText || '';
    byId('hh-excluded-terms').value = Array.isArray(settings.excludedTerms) ? settings.excludedTerms.join('\n') : '';
    byId('hh-daily-apply-limit').value = String(settings.dailyApplyLimit || 20);
    byId('hh-daily-chat-limit').value = String(settings.dailyChatReplyLimit || 30);
    byId('hh-daily-resume-limit').value = String(settings.dailyResumeLimit || 3);
  }

  if (!activeJob) {
    byId('hh-job-status').textContent = 'Активных задач нет';
  } else {
    const label = (hhJobTypeLabels[activeJob.jobType] || activeJob.jobType) + ' — ' +
      (hhJobStatusLabels[activeJob.status] || activeJob.status);
    const stats = ' (резюме: ' + activeJob.resumesSynced + ', откликов: ' + activeJob.vacanciesApplied + ', чатов: ' + activeJob.chatsReplied + ')';
    const extra = activeJob.status === 'failed' && activeJob.errorMessage ? ' · ' + activeJob.errorMessage : '';
    byId('hh-job-status').textContent = label + stats + extra;
  }

  const isBusy = Boolean(activeJob && (activeJob.status === 'queued' || activeJob.status === 'running'));
  for (const id of ['hh-run-full-cycle', 'hh-run-resume', 'hh-run-apply', 'hh-run-chat']) {
    byId(id).disabled = !session || isBusy || Boolean(needsAction);
  }

  const list = byId('hh-actions-list');
  const rows = Array.isArray(actions) ? actions : [];
  list.replaceChildren(...rows.map((item) => {
    const li = document.createElement('li');
    const titleLine = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = hhActionKindLabels[item.actionKind] || item.actionKind;
    titleLine.append(strong);
    const details = [item.targetTitle, item.companyName].filter(Boolean).join(' · ');
    if (details) {
      const span = document.createElement('span');
      span.textContent = ' — ' + details;
      titleLine.append(span);
    }
    const href = safeHhUrl(item.targetUrl);
    if (href) {
      const link = document.createElement('a');
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'hh-action-link';
      link.textContent = 'Открыть на hh.ru ↗';
      titleLine.append(link);
    }
    li.append(titleLine);

    if (item.summary) {
      const summary = document.createElement('p');
      summary.className = 'event-text';
      summary.textContent = item.summary;
      li.append(summary);
    }

    const meta = document.createElement('div');
    meta.className = 'hh-action-meta';
    meta.textContent = date.format(new Date(item.createdAt)) + ' · статус: ' + item.status;
    li.append(meta);
    return li;
  }));
  byId('hh-actions-empty').hidden = rows.length > 0;
}

function scheduleHhPoll(activeJob) {
  if (hhPollTimer) { clearTimeout(hhPollTimer); hhPollTimer = 0; }
  const isRunning = activeJob && (activeJob.status === 'queued' || activeJob.status === 'running');
  if (!isRunning || byId('applications').hidden || hhPollCount >= HH_POLL_MAX_ATTEMPTS) return;
  const generation = hhPollGeneration;
  const expectedSession = sessionVersion;
  hhPollTimer = setTimeout(async () => {
    hhPollTimer = 0;
    if (generation !== hhPollGeneration || expectedSession !== sessionVersion || byId('applications').hidden) return;
    hhPollCount++;
    try {
      const state = await api(hhPath + '/state');
      if (generation !== hhPollGeneration || expectedSession !== sessionVersion || byId('applications').hidden) return;
      renderHhState(state, true);
      scheduleHhPoll(state.activeJob);
    } catch {
      // Silent poll backoff; user can click manual refresh.
    }
  }, HH_POLL_INTERVAL_MS);
}

async function loadHhAutopilotState(preserveSettingsForm = false) {
  const generation = ++hhPollGeneration;
  hhPollCount = 0;
  if (hhPollTimer) { clearTimeout(hhPollTimer); hhPollTimer = 0; }
  const state = await api(hhPath + '/state');
  if (generation !== hhPollGeneration) return;
  renderHhState(state, preserveSettingsForm);
  scheduleHhPoll(state.activeJob);
}

async function openApplications() {
  byId('application-hub').hidden = false;
  byId('application-detail').hidden = true;
  view('applications');
  await loadHhAutopilotState(false);
}

async function openApplicationDemo() {
  await openApplications();
  try {
    const { accounts } = await api(applicationsPath + '/accounts');
    byId('application-demo-disabled').hidden = true;
    byId('application-demo').hidden = false;
    byId('open-application-demo').setAttribute('aria-expanded', 'true');
    setApplicationOptions('application-account', accounts, (account) => account.title, 'Нет аккаунта');
    // These functions render on success. Do not leave one rendering after the
    // other has rejected with 401 and run() has cleared this session's UI.
    await loadApplicationList(true);
    await loadApplicationCatalog();
  } catch (error) {
    if (error.status === 403 && error.code === 'demo_disabled') {
      byId('application-demo').hidden = true;
      byId('open-application-demo').setAttribute('aria-expanded', 'false');
      byId('open-application-demo').hidden = true;
      byId('application-demo-disabled').hidden = false;
      byId('application-demo-disabled').textContent = error.message || 'Демо-стенд откликов отключён в рабочем режиме. Для ручных откликов на hh.ru используйте расширение браузера выше.';
      return;
    }
    throw error;
  }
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

let hhCampaign;

function resetCampaignPreview() {
  hhCampaign = null;
  const preview = byId('hh-campaign-preview');
  preview.replaceChildren();
  preview.hidden = true;
  byId('hh-export').disabled = true;
  byId('hh-campaign-status').textContent = '';
}

byId('hh-campaign-form').oninput = resetCampaignPreview;
byId('hh-campaign-form').onsubmit = (event) => {
  event.preventDefault();
  resetCampaignPreview();
  try {
    const companies = campaignLines('hh-companies', 'Компании');
    const vacancyTerms = campaignLines('hh-vacancy-terms', 'Ключевые фразы');
    const resumeUrl = byId('hh-resume-url').value;
    if (!/^https:\/\/hh\.ru\/resume\/[A-Za-z0-9]{1,128}(?![\s\S])/.test(resumeUrl)) {
      throw new Error('Укажите ссылку вида https://hh.ru/resume/ и идентификатор из латинских букв и цифр, без параметров.');
    }
    const letter = byId('hh-letter').value;
    if (letter.length > HH_CAMPAIGN_MAX_LETTER_LENGTH) throw new Error('Письмо — до 4000 символов.');
    const limitText = byId('hh-limit').value;
    const limit = Number(limitText);
    if (!/^[0-9]+$/.test(limitText) || !Number.isInteger(limit) || limit < 1 || limit > HH_CAMPAIGN_MAX_LIMIT) {
      throw new Error('Число кандидатов — целое число от 1 до 20.');
    }
    hhCampaign = { version: 1, companies, vacancyTerms, resumeUrl, letter, limit };
    const preview = byId('hh-campaign-preview');
    for (const [label, value] of [
      ['Компании', companies.join(', ')], ['Вакансии', vacancyTerms.join(', ')],
      ['Резюме', resumeUrl], ['Письмо', letter || 'Без письма'], ['Кандидатов', String(limit)],
    ]) {
      const title = document.createElement('dt');
      const content = document.createElement('dd');
      title.textContent = label;
      content.textContent = value;
      content.className = 'event-text';
      preview.append(title, content);
    }
    preview.hidden = false;
    byId('hh-export').disabled = false;
  } catch (error) {
    byId('hh-campaign-status').textContent = error.message;
  }
};

byId('hh-export').onclick = () => {
  if (!hhCampaign) return;
  const status = byId('hh-campaign-status');
  let objectUrl;
  let link;
  try {
    objectUrl = URL.createObjectURL(new Blob([JSON.stringify(hhCampaign, null, 2)], { type: 'application/json' }));
    link = document.createElement('a');
    link.href = objectUrl;
    link.download = HH_CAMPAIGN_FILENAME;
    document.body.append(link);
    link.click();
    status.textContent = 'Скачан ' + HH_CAMPAIGN_FILENAME + '. Импортируйте его в «Помощник откликов на HH» в Chrome.';
  } catch {
    status.textContent = 'Не удалось скачать настройки. Попробуйте снова.';
  } finally {
    link?.remove();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
};

byId('open-applications').onclick = () => run(openApplications, byId('open-applications'));
byId('hh-refresh').onclick = () => run(() => loadHhAutopilotState(true), byId('hh-refresh'));

byId('hh-session-file').onchange = async () => {
  const file = byId('hh-session-file').files?.[0];
  if (!file) return;
  if (file.size > 512 * 1024) {
    byId('hh-session-feedback').textContent = 'Файл storageState.json слишком велик (максимум 512 КБ).';
    byId('hh-session-file').value = '';
    return;
  }
  try {
    byId('hh-session-json').value = await file.text();
    byId('hh-session-feedback').textContent = 'Файл прочитан. Нажмите «Сохранить сессию hh.ru» для зашифрованной загрузки.';
  } catch {
    byId('hh-session-feedback').textContent = 'Не удалось прочитать выбранный файл.';
  }
};

byId('hh-session-form').onsubmit = (event) => {
  event.preventDefault();
  byId('hh-session-feedback').textContent = '';
  const raw = byId('hh-session-json').value.trim();
  if (!raw) {
    byId('hh-session-feedback').textContent = 'Выберите файл storageState.json или вставьте JSON с cookies.';
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    byId('hh-session-feedback').textContent = 'Некорректный JSON в storageState.';
    return;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cookies) || parsed.cookies.length === 0) {
    byId('hh-session-feedback').textContent = 'В storageState должен быть непустой массив cookies.';
    return;
  }
  run(async () => {
    await api(hhPath + '/session', 'PUT', { storageState: parsed });
    byId('hh-session-json').value = '';
    byId('hh-session-file').value = '';
    byId('hh-session-feedback').textContent = 'Сессия hh.ru зашифрована (AES-256-GCM) и сохранена.';
    await loadHhAutopilotState(true);
  }, event.submitter || byId('hh-session-save'));
};

byId('hh-session-delete').onclick = () => run(async () => {
  await api(hhPath + '/session', 'DELETE');
  byId('hh-session-json').value = '';
  byId('hh-session-file').value = '';
  byId('hh-session-feedback').textContent = 'Сессия hh.ru отключена и удалена с сервера.';
  await loadHhAutopilotState(true);
}, byId('hh-session-delete'));

byId('hh-autopilot-settings-form').onsubmit = (event) => {
  event.preventDefault();
  byId('hh-settings-status').textContent = '';
  const salaryRaw = byId('hh-desired-salary').value.trim();
  const desiredSalary = salaryRaw === '' ? null : Number(salaryRaw);
  if (desiredSalary !== null && (!Number.isInteger(desiredSalary) || desiredSalary < 0 || desiredSalary > 100_000_000)) {
    byId('hh-settings-status').textContent = 'Укажите корректную желаемую зарплату (целое число от 0 до 100 000 000).';
    return;
  }
  const dailyApplyLimit = Number(byId('hh-daily-apply-limit').value);
  const dailyChatReplyLimit = Number(byId('hh-daily-chat-limit').value);
  const dailyResumeLimit = Number(byId('hh-daily-resume-limit').value);
  if (!Number.isInteger(dailyApplyLimit) || dailyApplyLimit < 1 || dailyApplyLimit > 100
    || !Number.isInteger(dailyChatReplyLimit) || dailyChatReplyLimit < 1 || dailyChatReplyLimit > 100
    || !Number.isInteger(dailyResumeLimit) || dailyResumeLimit < 1 || dailyResumeLimit > 20) {
    byId('hh-settings-status').textContent = 'Проверьте дневные лимиты (отклики 1–100, чаты 1–100, резюме 1–20).';
    return;
  }
  const excludedTerms = byId('hh-excluded-terms').value
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 50);

  run(async () => {
    await api(hhPath + '/settings', 'PUT', {
      autopilotEnabled: byId('hh-autopilot-enabled').checked,
      targetRole: byId('hh-target-role').value.trim(),
      searchQuery: byId('hh-search-query').value.trim(),
      desiredSalary,
      profileText: byId('hh-profile-text').value.trim(),
      excludedTerms,
      dailyApplyLimit,
      dailyChatReplyLimit,
      dailyResumeLimit,
    });
    byId('hh-settings-status').textContent = 'Настройки автопилота и дневные лимиты сохранены.';
    await loadHhAutopilotState(false);
  }, event.submitter || byId('hh-settings-save'));
};

for (const [buttonId, jobType] of [
  ['hh-run-full-cycle', 'full_cycle'],
  ['hh-run-resume', 'resume_sync'],
  ['hh-run-apply', 'vacancy_apply'],
  ['hh-run-chat', 'chat_reply'],
]) {
  byId(buttonId).onclick = () => run(async () => {
    await api(hhPath + '/run', 'POST', { jobType });
    await loadHhAutopilotState(true);
  }, byId(buttonId));
}

byId('hh-stop').onclick = () => run(async () => {
  await api(hhPath + '/stop', 'POST');
  await loadHhAutopilotState(true);
}, byId('hh-stop'));

byId('hh-resume-after-action').onclick = () => run(async () => {
  await api(hhPath + '/resume', 'POST');
  await loadHhAutopilotState(true);
}, byId('hh-resume-after-action'));
byId('applications-back').onclick = () => { view('history'); notice(); };
byId('application-detail-back').onclick = () => run(openApplicationDemo, byId('application-detail-back'));
byId('open-application-demo').onclick = () => {
  if (byId('application-demo').hidden) run(openApplicationDemo, byId('open-application-demo'));
  else {
    byId('application-demo').hidden = true;
    byId('open-application-demo').setAttribute('aria-expanded', 'false');
  }
};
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

async function openBilling() {
  view('billing');
  const renderVersion = viewVersion;
  const root = byId('billing-models-summary');
  const loading = document.createElement('p');
  loading.className = 'billing-muted';
  loading.textContent = 'Загружаем активные модели…';
  root.replaceChildren(loading);
  const settings = await api('/settings');
  if (renderVersion !== viewVersion || byId('billing').hidden) return;
  const rows = ['speech', 'text', 'vision'].map((kind) => {
    const activeModel = resolveActiveModel(settings, kind);
    const row = document.createElement('div');
    row.className = 'billing-model-row';
    const label = document.createElement('span');
    label.textContent = modelLabels[kind];
    const value = document.createElement('strong');
    value.textContent = cleanModelName(activeModel);
    row.append(label, value);
    return row;
  });
  root.replaceChildren(...rows);
}

byId('open-billing').onclick = () => run(openBilling, byId('open-billing'));
byId('billing-back').onclick = () => run(runHistory, byId('billing-back'));
byId('desktop-handoff-approve').onclick = () => run(async () => {
  if (!pendingDesktopHandoff) return;
  await api('/desktop-login/approve', 'POST', { handoffId: pendingDesktopHandoff });
  clearDesktopHandoffParam();
  notice('Вход в GhostTalk Desktop подтверждён! Можно вернуться в приложение.');
}, byId('desktop-handoff-approve'));
byId('desktop-handoff-cancel').onclick = () => {
  clearDesktopHandoffParam();
  notice('Запрос входа в GhostTalk Desktop отменён.');
};

${cabinetPracticeScript}

async function openInitialSection() {
  const section = window.location.hash.slice(1);
  if (section === 'goals') await openCabinetGoals();
  else if (section === 'practice') await openCabinetPractice();
  else if (section === 'settings') await loadSettings();
  else if (section === 'documents') await loadDocuments();
  else if (section === 'applications') await openApplications();
  else if (section === 'billing') await openBilling();
  else await runHistory();
}

run(async () => {
  try {
    const { user } = await api('/me');
    showProfile(user);
    await openInitialSection();
  } catch (error) {
    if (error.status !== 401) throw error;
    signedOut();
  }
});
`;
