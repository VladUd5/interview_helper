export const appJs = String.raw`(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const one = (selector) => document.querySelector(selector);
  const nav = byId('navigation');
  const menu = byId('menu');
  const setMenu = (visible) => {
    nav.classList.toggle('open', visible);
    menu.setAttribute('aria-expanded', String(visible));
  };
  menu.addEventListener('click', () => setMenu(!nav.classList.contains('open')));
  document.addEventListener('click', (event) => { if (!menu.contains(event.target)) setMenu(false); });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && nav.classList.contains('open')) { setMenu(false); menu.focus(); }
  });
  const banner = byId('cookie-banner');
  try { banner.hidden = localStorage.getItem('ghosttalk_cookie_consent') === 'accepted'; }
  catch { banner.hidden = false; }
  byId('cookie-banner-accept').addEventListener('click', () => {
    banner.hidden = true;
    try { localStorage.setItem('ghosttalk_cookie_consent', 'accepted'); } catch {}
  });
  if (!byId('overview')) return;

  const initial = document.body.dataset.initialSection;
  if (initial && !location.hash) byId(initial)?.scrollIntoView({ behavior: 'instant' });
  const anchors = Array.from(nav.querySelectorAll('a'));
  const indicateSection = () => {
    const bottom = window.scrollY + innerHeight >= document.documentElement.scrollHeight - 4;
    let current = anchors[0];
    for (const anchor of anchors) {
      const section = byId(anchor.hash.slice(1));
      if (section && (bottom || section.getBoundingClientRect().top <= innerHeight * 0.3)) current = anchor;
    }
    for (const anchor of anchors) {
      if (anchor === current) anchor.setAttribute('aria-current', 'location');
      else anchor.removeAttribute('aria-current');
    }
  };
  indicateSection();
  window.addEventListener('scroll', indicateSection, { passive: true });

  const toggle = (id, draw) => {
    const button = byId(id);
    button.addEventListener('click', () => {
      const active = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(active));
      draw(active);
    });
  };
  // These switches only change a local demonstration. No media APIs or external requests.
  toggle('demo-mic', (active) => { one('.speaking span').textContent = active ? 'Говорит' : 'Звук выключен'; one('.speaking svg').toggleAttribute('hidden', !active); });
  toggle('demo-video', (active) => { one('.video').hidden = !active; one('.video-off').hidden = active; });
  toggle('demo-share', (active) => { one('.code').hidden = !active; });
  const dialog = byId('zoom-dialog');
  const screenshot = one('.app-shot img');
  const descriptions = [
    'Как сохранить согласованность данных между шардами PostgreSQL?',
    'А что произойдёт, если обработчик получит событие дважды?',
    'Как проверить, что решение выдержит рост нагрузки?'
  ];
  let question = 0;
  function go(index) {
    question = (index + descriptions.length) % descriptions.length;
    byId('example-count').textContent = 'Вопрос ' + (question + 1) + ' из ' + descriptions.length;
    for (const shot of [screenshot, dialog.querySelector('img')]) {
      shot.src = '/assets/focus-' + question + '.webp';
      shot.alt = 'GhostTalk · Фокус. ' + descriptions[question] + ' Короткий и полный ответы.';
    }
  }
  byId('next-example').addEventListener('click', () => go(question + 1));
  byId('previous-example').addEventListener('click', () => go(question - 1));
  one('.app-shot').addEventListener('click', () => { go(question); dialog.showModal(); });
  byId('close-zoom').addEventListener('click', () => dialog.close());
  byId('zoom-next').addEventListener('click', () => go(question + 1));
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  function showCall(active) {
    byId('call-grid').hidden = byId('demo-controls').hidden = !active;
    byId('call-ended').hidden = active;
    if (active) {
      for (const button of document.querySelectorAll('.toggle[aria-pressed="false"]')) button.click();
      go(0);
    }
    byId(active ? 'next-example' : 'restart').focus({ preventScroll: true });
  }
  byId('end-demo').addEventListener('click', () => showCall(false));
  byId('restart').addEventListener('click', () => showCall(true));

  let copyTimer;
  byId('copy')?.addEventListener('click', async () => {
    const label = one('#copy span');
    const command = byId('install');
    try {
      await navigator.clipboard.writeText(command.textContent);
      label.textContent = 'Скопировано';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(command);
      const selection = window.getSelection();
      if (selection) { selection.removeAllRanges(); selection.addRange(range); }
      label.textContent = 'Нажмите Ctrl+C';
    }
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { label.textContent = 'Копировать'; }, 2500);
  });

  const list = byId('status-list');
  const more = byId('more-models');
  const status = byId('status-message');
  const refresh = byId('status-refresh');
  const kinds = { speech: 'Речь', text: 'Текст', vision: 'Экран' };
  let models = [];
  let expanded = false;
  const el = (tag, value) => {
    const child = document.createElement(tag);
    child.textContent = value;
    return child;
  };
  function draw() {
    list.replaceChildren();
    more.hidden = models.length <= 4;
    more.textContent = expanded ? 'Свернуть' : 'Все модели (' + models.length + ')';
    more.setAttribute('aria-expanded', String(expanded));
    for (const row of expanded ? models : models.slice(0, 4)) {
      const entry = document.createElement('article');
      entry.className = 'status-row';
      entry.dataset.status = row.status;
      const measured = row.measuredAt ? new Date(row.measuredAt).toLocaleString('ru-RU') : 'нет измерений';
      entry.title = 'Замеров: ' + row.sampleCount + '. Последний: ' + measured;
      const label = el('b', row.statusLabel);
      label.prepend(document.createElement('i'));
      const value = el('span', row.latencyMs === null ? '—' : row.latencyMs.toLocaleString('ru-RU') + ' мс');
      value.className = 'value';
      entry.append(el('strong',row.name),label,el('span',kinds[row.kind]),value);
      list.append(entry);
    }
  }
  more.addEventListener('click', () => { expanded = !expanded; draw(); });
  let active;
  const load = async () => {
    if (active) return;
    active = new AbortController();
    const timeout = setTimeout(() => active?.abort(), 7000);
    refresh.disabled = true;
    status.textContent = 'Обновляем…';
    status.dataset.status = 'unknown';
    try {
      const response = await fetch('/api/public/status', { credentials: 'omit', cache: 'no-store', signal: active.signal });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (!Array.isArray(data.models)) throw Error();
      models = data.models;
      byId('status-location').textContent = data.serverLocation || '';
      const summary = [data.servers?.speech?.status, data.servers?.llm?.status];
      const state = ['red','yellow','unknown'].find((kind) => summary.includes(kind))
        || (summary.every((value) => value === 'green') ? 'green' : 'unknown');
      status.dataset.status = state;
      status.textContent = { green: 'Все модели отвечают', yellow: 'Есть задержки', red: 'Есть сбои', unknown: 'Недостаточно свежих замеров' }[state];
      draw();
    } catch {
      models = [];
      draw();
      byId('status-location').textContent = '';
      status.dataset.status = 'unknown';
      status.textContent = 'Статус недоступен. Повторите запрос.';
    } finally { clearTimeout(timeout); refresh.disabled = false; active = undefined; }
  };
  refresh.addEventListener('click', load);
  const timer = setInterval(() => { if (!document.hidden) void load(); }, 60000);
  window.addEventListener('pagehide', () => { clearInterval(timer); clearTimeout(copyTimer); active?.abort(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted) void load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void load(); });
  void load();
})();`;
