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
let documentPollCount = 0;
let viewVersion = 0;
let sessionVersion = 0;
let latencyPollTimer = 0;
let latencyPollBackoff = 15_000;
let latencyRequest = false;
let latencyRequestGeneration = 0;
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
  byId('model-reconciliation-notice').textContent = '';
  byId('model-reconciliation-notice').hidden = true;
  byId('model-forms').replaceChildren();
  byId('model-latency-list').replaceChildren();
  byId('model-latency-status').textContent = '';
  byId('billing-models-summary').replaceChildren();
  byId('upload-form').reset();
  byId('search-form').reset();
  byId('search-mode').textContent = '';
  byId('semantic-status').textContent = '';
  byId('semantic-enable').hidden = false;
  byId('semantic-revoke').hidden = true;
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
  const [settingsSnapshot, { contexts }, accessSnapshot] = await Promise.all([
    api('/settings'),
    api('/settings/contexts'),
    api('/account/access').catch(() => null),
  ]);
  const { choices, defaults = {}, models, reconciliationNotices = [] } = settingsSnapshot;
  if (renderVersion !== viewVersion || byId('settings').hidden) return;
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
        renderModelLatency(settingsSnapshot);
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
        renderModelLatency(settingsSnapshot);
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
let documentPollTimer = 0;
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
async function loadDocuments(poll = false) {
  if (documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (!poll) documentPollCount = 0;
  view('documents');
  const renderVersion = viewVersion;
  const requestSession = sessionVersion;
  const payload = await api('/documents');
  if (renderVersion !== viewVersion || requestSession !== sessionVersion || byId('documents').hidden) return;
  const documents = payload.documents || [];
  if (payload.semantic) semanticSettings = payload.semantic;
  renderSemanticSettings();
  documentRows = documents;
  const rows = documents.map((doc) => {
    const item = document.createElement('li');
    const state = document.createElement('span');
    const semanticLabel = semanticStateLabels[doc.semanticState || 'not_requested'] || 'Семантика: неизвестно';
    const modelNote = doc.semanticModelKey ? ' (' + doc.semanticModelKey + ')' : '';
    const errorNote = doc.semanticState === 'failed' && doc.semanticError
      ? ' — ' + (semanticErrorLabels[doc.semanticError] || 'ошибка индексации')
      : '';
    state.textContent = doc.name + ' · Извлечение: ' + (documentLabels[doc.state] || 'Статус неизвестен') +
      (doc.state === 'failed' ? ' — удалите и загрузите файл ещё раз' : '') +
      ' · ' + semanticLabel + modelNote + errorNote;
    item.append(state);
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
      item.append(reindex);
    }
    const remove = document.createElement('button');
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
    item.append(remove);
    return item;
  });
  byId('document-list').replaceChildren(...rows);
  const indexing = documents.some((doc) => doc.state === 'pending' || doc.semanticState === 'pending' || doc.semanticState === 'processing');
  byId('documents-empty').hidden = documents.some((doc) => doc.state === 'ready');
  if (indexing && documentPollCount < 5) {
    documentPollCount++;
    documentPollTimer = window.setTimeout(() => {
      if (requestSession !== sessionVersion || renderVersion !== viewVersion || byId('documents').hidden) return;
      run(() => loadDocuments(true));
    }, 2500);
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
  byId('search-results').replaceChildren();
  byId('search-mode').textContent = '';
  notice('Согласие отозвано; сохранённые векторы и кэш удалены. Уже отправленные ранее данные нельзя отозвать у внешнего провайдера.');
  await loadDocuments();
}, byId('semantic-revoke'));

byId('open-documents').onclick = () => run(loadDocuments, byId('open-documents'));
byId('refresh-documents').onclick = () => run(loadDocuments, byId('refresh-documents'));
byId('documents-back').onclick = () => run(runHistory, byId('documents-back'));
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
    notice('Загружаем файл и отправляем на индексацию…');
    const renderVersion = viewVersion;
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    await api('/documents', 'POST', { name: file.name, format, content });
    if (renderVersion !== viewVersion || byId('documents').hidden) return;
    byId('upload-form').reset();
    await loadDocuments();
  }, event.submitter);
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
  for (const id of ['application-draft-form', 'application-edit-form', 'application-search-form', 'hh-campaign-form']) byId(id).reset();
  for (const id of [
    'application-list', 'application-account', 'application-vacancy', 'application-resume', 'application-edit-resume',
    'application-title', 'application-status', 'application-preview-account', 'application-preview-employer',
    'application-preview-vacancy', 'application-preview-resume', 'application-version', 'application-preview-letter',
    'application-events', 'application-receipt', 'hh-campaign-status',
  ]) byId(id).replaceChildren();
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

function openApplications() {
  byId('application-hub').hidden = false;
  byId('application-detail').hidden = true;
  view('applications');
}

async function openApplicationDemo() {
  openApplications();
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
