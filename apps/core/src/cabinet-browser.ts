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
let documentPollCount = 0;
let viewVersion = 0;
let sessionVersion = 0;
let latencyPollTimer = 0;
let latencyPollBackoff = 15_000;
let latencyRequest = false;
let latencyRequestGeneration = 0;

function notice(message = '', retry = null) {
  byId('notice').textContent = message;
  byId('retry').hidden = !retry;
  byId('retry').onclick = retry ? () => run(retry) : null;
}

function view(name) {
  viewVersion++;
  if (name !== 'settings') {
    latencyRequestGeneration++;
    latencyRequest = false;
    if (latencyPollTimer) { clearTimeout(latencyPollTimer); latencyPollTimer = 0; }
  }
  if (name !== 'documents' && documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (name !== 'detail' && reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = 0; }
  for (const id of ['login', 'history', 'detail', 'settings', 'documents', 'applications']) byId(id).hidden = id !== name;
}

function signedOut(message) {
  sessionVersion++;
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
  clearReviewSource();
  renderDemoReview();
  byId('delete-meeting').hidden = true;
  byId('no-events').hidden = true;
  byId('code').value = '';
  byId('email').value = '';
  email = '';
  byId('context-form').reset();
  byId('context-form').hidden = true;
  byId('context-name').value = '';
  byId('context-list').replaceChildren();
  byId('context-empty').hidden = true;
  byId('context-create').hidden = false;
  contextRows = []; editingContextId = null; contextBaseline = '';
  documentRows = [];
  byId('model-forms').replaceChildren();
  byId('model-latency-list').replaceChildren();
  byId('model-latency-status').textContent = '';
  byId('upload-form').reset();
  byId('search-form').reset();
  for (const id of ['document-list', 'search-results', 'review-status', 'review-questions']) byId(id).replaceChildren();
  byId('documents-empty').hidden = true;
  cursor = null;
  resetApplications();
  view('login');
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
const reviewLabels = { pending: 'Разбор готовится', ready: 'Разбор готов', failed: 'Разбор не удался — можно повторить', unavailable: 'Разбор недоступен', missing: 'Разбор ещё не запрошен', outdated: 'Данные изменились — нужен повторный разбор', empty: 'Нет событий для разбора', not_applicable: 'Разбор доступен после завершения встречи' };
function renderReview(result) {
  byId('review-status').textContent = reviewLabels[result.state] || 'Статус разбора неизвестен';
  const items = result.state === 'ready' ? result.items : [];
  byId('review-questions').replaceChildren(...items.map((item) => {
    const li = document.createElement('li');
    const title = document.createElement('strong'); title.textContent = item.kind; li.append(title);
    const summary = document.createElement('p'); summary.textContent = item.text; li.append(summary);
    for (const evidence of item.evidence ?? []) {
      const quote = document.createElement('blockquote'); quote.textContent = '«' + evidence.quote + '»'; li.append(quote);
      const link = document.createElement('button'); link.type = 'button'; link.className = 'secondary';
      link.textContent = 'К источнику';
      link.onclick = () => run(() => loadSource(evidence.eventId), link);
      li.append(link);
    }
    return li;
  }));
  const coverage = result.state === 'ready' && result.coverage;
  byId('review-coverage').textContent = coverage
    ? 'Охват: включено ' + coverage.includedEvents + ' из как минимум ' + coverage.storedEventsAtLeast + ' событий' + (coverage.truncated ? ' (часть истории не вошла)' : '') + '. Это анализ сохранённых данных, не доказательство произнесённого ответа.'
    : '';
}
async function loadReview(poll = false) {
  const meetingId = currentMeetingId;
  const renderVersion = viewVersion;
  const result = await api('/meetings/' + encodeURIComponent(meetingId) + '/review');
  if (meetingId !== currentMeetingId || renderVersion !== viewVersion || byId('detail').hidden) return result;
  renderReview(result);
  if (reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = 0; }
  if (result.state === 'pending' && reviewPollCount < 5) {
    reviewPollCount++;
    reviewPollTimer = window.setTimeout(() => run(() => loadReview(true)), 2500);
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
  byId('review-questions').replaceChildren();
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
  await loadReview();
}, byId('request-review'));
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
function latencyLabel(metric, label) {
  if (!metric) return label + ': Нет замеров';
  if (metric.status === 'unavailable') return label + ': Недоступна';
  if (metric.status === 'unchecked') return label + ': Не проверено';
  if (metric.stale || metric.status === 'stale') return label + ': Устарело';
  const p50 = metric.p50Ms, p95 = metric.p95Ms;
  const valid = (value) => value !== null && value !== undefined && Number.isFinite(value) && value >= 0;
  if (!valid(p50) && !valid(metric.lastMs)) return label + ': Нет замеров';
  const value = valid(p50) ? 'p50 ' + Math.round(p50) + ' мс' + (valid(p95) ? ' / p95 ' + Math.round(p95) + ' мс' : '') : 'последнее ' + Math.round(metric.lastMs) + ' мс';
  const source = metric.source === 'live-traffic' ? 'живой трафик' : metric.source === 'live-benchmark' ? 'бенчмарк' : metric.source === 'transport-probe' ? 'API RTT' : 'offline fixture';
  const measuredAt = metric.measuredAt ? ' · ' + new Date(metric.measuredAt).toLocaleString('ru-RU') : '';
  return label + ': ' + value + ' · ' + metric.sampleCount + ' зам. · ' + source + ' · ' + metric.boundary + '; ' + metric.mode +
    (metric.sampleCount < 30 ? ' · p95 предварительный' : '') + measuredAt;
}
function renderModelLatency(settings) {
  const root = byId('model-latency-list');
  root.replaceChildren();
  const metrics = settings.latency || {};
  const speech = document.createElement('p');
  const speechModel = (settings.models || []).find((model) => model.kind === 'speech' && (model.features || []).includes('realtime')) ||
    (settings.models || []).find((model) => model.kind === 'speech');
  const fixedDelay = speechModel && (speechModel.features || []).includes('fixed-delay-80ms');
  speech.textContent = (speechModel ? speechModel.title : 'Модель не настроена') + (fixedDelay ? ' · фиксированная задержка модели 80 мс' : '') + ' · ' +
    'Соединение: ' + ((metrics.speech && metrics.speech.connection) || 'Не проверено') + ' · ' +
    latencyLabel(metrics.speech && metrics.speech.firstWord, 'Первое слово') + ' · ' +
    latencyLabel(metrics.speech && metrics.speech.silenceToFinal, 'Сигнал тишины → финал');
  root.append(speech);
  for (const kind of ['text', 'vision']) {
    const heading = document.createElement('h3');
    heading.textContent = modelLabels[kind];
    root.append(heading);
    const entries = (settings.models || []).filter((model) => model.kind === kind).slice().sort((a, b) => {
      const left = metrics.models && metrics.models[a.key] && metrics.models[a.key].ttft;
      const right = metrics.models && metrics.models[b.key] && metrics.models[b.key].ttft;
      const lv = left && !left.stale && left.status !== 'stale' && Number.isFinite(left.p50Ms) ? left.p50Ms : null;
      const rv = right && !right.stale && right.status !== 'stale' && Number.isFinite(right.p50Ms) ? right.p50Ms : null;
      if (lv === null && rv !== null) return 1;
      if (rv === null && lv !== null) return -1;
      return lv === null ? a.title.localeCompare(b.title, 'ru') : lv - rv;
    });
    for (const model of entries) {
      const row = document.createElement('p');
      const perModel = metrics.models && metrics.models[model.key] || {};
      const saved = (settings.choices && settings.choices[kind]) || (settings.defaults && settings.defaults[kind]);
      row.textContent = model.title + ' · ' + model.provider + (model.enabled === false ? ' · Недоступна (отключена)' : ' · Доступна') +
        (saved === model.key ? ' · Для следующих встреч' : '') + ' · ' + latencyLabel(perModel.apiRtt, 'API RTT') + ' · ' + latencyLabel(perModel.ttft, 'TTFT');
      root.append(row);
    }
  }
  byId('model-latency-status').textContent = metrics.updatedAt ? 'Обновлено: ' + new Date(metrics.updatedAt).toLocaleTimeString('ru-RU') : 'Нет актуальных замеров';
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
async function loadSettings() {
  view('settings');
  const renderVersion = viewVersion;
  const [settingsSnapshot, { contexts }] = await Promise.all([api('/settings'), api('/settings/contexts')]);
  const { choices, defaults = {}, models } = settingsSnapshot;
  if (renderVersion !== viewVersion || byId('settings').hidden) return;
  contextRows = contexts;
  // The same authenticated settings response carries only sanitized aggregate metrics.
  renderModelLatency(settingsSnapshot);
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
      const fallbacks = (model?.fallbacks ?? []).map((fallback) => options.find((option) => option.key === fallback)?.title).filter(Boolean);
      const prefix = choices[kind] && !available && !explicit ? 'Прежний выбор недоступен. ' : '';
      status.textContent = prefix + (model
        ? (explicit ? 'Выбрана: ' : 'По умолчанию: ') + model.title : 'Модель по умолчанию недоступна')
        + (kind === 'speech' && model && (model.features || []).includes('fixed-delay-80ms') ? '. Nexara и задержка 80 мс зафиксированы.' : '')
        + (fallbacks.length ? '. Резерв в каталоге: ' + fallbacks.join(', ') : '');
    };
    select.add(new Option('Выберите модель', ''));
    select.options[0].disabled = true;
    for (const model of options) {
      const perModel = settingsSnapshot.latency && settingsSnapshot.latency.models && settingsSnapshot.latency.models[model.key] || {};
      const suffix = ' · ' + latencyLabel(perModel.ttft, 'TTFT') + ' · ' + latencyLabel(perModel.apiRtt, 'API RTT');
      const profile = model.reasoning ? ' · ' + model.reasoning : '';
      const provider = model.provider ? ' · ' + model.provider : '';
      const option = new Option(model.title + provider + profile + suffix + (model.enabled === false ? ' · Недоступна (отключена)' : ''), model.key);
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
let documentPollTimer = 0;
async function loadDocuments(poll = false) {
  if (documentPollTimer) { clearTimeout(documentPollTimer); documentPollTimer = 0; }
  if (!poll) documentPollCount = 0;
  view('documents');
  const renderVersion = viewVersion;
  const { documents } = await api('/documents');
  if (renderVersion !== viewVersion || byId('documents').hidden) return;
  documentRows = documents;
  const rows = documents.map((doc) => {
    const item = document.createElement('li');
    const remove = document.createElement('button');
    remove.textContent = 'Удалить «' + doc.name + '»';
    remove.onclick = () => run(async () => {
      if (!window.confirm('Удалить документ «' + doc.name + '»?')) return;
      const renderVersion = viewVersion;
      await api('/documents/' + encodeURIComponent(doc.id), 'DELETE');
      if (renderVersion !== viewVersion || byId('documents').hidden) return;
      byId('search-results').replaceChildren();
      await loadDocuments();
    }, remove);
    const state = document.createElement('span');
    state.textContent = doc.name + ' · ' + (documentLabels[doc.state] || 'Статус неизвестен') + (doc.state === 'failed' ? ' — удалите и загрузите файл ещё раз' : '');
    item.append(state, remove);
    return item;
  });
  byId('document-list').replaceChildren(...rows);
  const indexing = documents.some((doc) => doc.state === 'pending');
  byId('documents-empty').hidden = documents.some((doc) => doc.state === 'ready');
  if (indexing && documentPollCount < 5) {
    documentPollCount++;
    documentPollTimer = window.setTimeout(() => run(() => loadDocuments(true)), 2500);
  }
}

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
  const renderVersion = viewVersion;
  run(async () => {
    const { fragments, results } = await api('/documents/search', 'POST', { query });
    if (renderVersion !== viewVersion || byId('documents').hidden) return;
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
    button.textContent = item.vacancy.title + ' · ' + applicationStatusLabels[item.status];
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
  byId('application-demo').hidden = false;
  byId('open-application-demo').setAttribute('aria-expanded', 'true');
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

async function openInitialSection() {
  const section = window.location.hash.slice(1);
  if (section === 'settings') await loadSettings();
  else if (section === 'documents') await loadDocuments();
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
