export const appJs = `(() => {
  const KIND_LABELS = {
    speech: 'Речь',
    text: 'Текст',
    vision: 'Экран',
  };

  const locationEl = document.getElementById('status-location');
  const messageEl = document.getElementById('status-message');
  const listEl = document.getElementById('status-list');
  const refreshBtn = document.getElementById('status-refresh');

  function setMessage(text) {
    if (!messageEl) return;
    messageEl.textContent = text;
    messageEl.hidden = !text;
  }

  function formatLatency(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    return Math.round(ms) + ' мс';
  }

  function renderModelRow(item) {
    const li = document.createElement('li');
    li.className = 'status-row';

    const main = document.createElement('div');
    main.className = 'status-model-main';

    const name = document.createElement('span');
    name.className = 'status-model-name';
    name.textContent = String(item.name || '');
    main.appendChild(name);

    const kindLabel = KIND_LABELS[item.kind];
    if (kindLabel) {
      const kind = document.createElement('span');
      kind.className = 'status-kind';
      kind.textContent = kindLabel;
      main.appendChild(kind);
    }

    const statusKey = item.status === 'green' || item.status === 'yellow' || item.status === 'red'
      ? item.status
      : 'red';
    const badge = document.createElement('span');
    badge.className = 'status-badge status-badge-' + statusKey;

    const dot = document.createElement('span');
    dot.className = 'dot dot-' + statusKey;
    dot.setAttribute('aria-hidden', 'true');
    badge.appendChild(dot);

    const label = document.createElement('span');
    label.textContent = String(item.statusLabel || (statusKey === 'green' ? 'Работает' : statusKey === 'yellow' ? 'Задержка' : 'Не работает — переключите'));
    badge.appendChild(label);

    const latency = document.createElement('span');
    latency.className = 'status-latency';
    latency.textContent = formatLatency(item.latencyMs);

    li.appendChild(main);
    li.appendChild(badge);
    li.appendChild(latency);
    return li;
  }

  function appendGroup(title, serverLoc, items) {
    if (!items.length || !listEl) return;
    const head = document.createElement('li');
    head.className = 'status-group-head';
    const titleEl = document.createElement('span');
    titleEl.textContent = title;
    const serverEl = document.createElement('span');
    serverEl.className = 'status-group-server';
    serverEl.textContent = 'Сервер: ' + (serverLoc || 'Европа');
    head.appendChild(titleEl);
    head.appendChild(serverEl);
    listEl.appendChild(head);
    for (const item of items) {
      listEl.appendChild(renderModelRow(item));
    }
  }

  function renderModels(models, servers) {
    if (!listEl) return;
    listEl.replaceChildren();
    if (!Array.isArray(models) || models.length === 0) {
      setMessage('Нет активных моделей.');
      return;
    }
    setMessage('');
    const speechItems = models.filter((m) => m.group === 'speech' || m.kind === 'speech');
    const llmItems = models.filter((m) => m.group === 'llm' || m.kind !== 'speech');
    appendGroup('Распознавание речи (STT)', servers && servers.speech && servers.speech.location, speechItems);
    appendGroup('LLM-модели (Текст и экран)', servers && servers.llm && servers.llm.location, llmItems);
  }

  async function loadStatus() {
    if (refreshBtn) refreshBtn.disabled = true;
    if (listEl && listEl.children.length === 0) {
      setMessage('Загружаем статус…');
    }
    try {
      const res = await fetch('/api/public/status', { cache: 'no-store' });
      if (!res.ok) throw new Error('status_' + res.status);
      const data = await res.json();
      if (locationEl && typeof data.serverLocation === 'string' && data.serverLocation.trim()) {
        locationEl.textContent = 'Сервер: ' + data.serverLocation.trim();
      }
      renderModels(data.models, data.servers);
    } catch {
      if (listEl) listEl.replaceChildren();
      setMessage('Не удалось загрузить статус. Попробуйте обновить.');
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      const cookieBanner = document.getElementById('cookie-banner');
  const cookieAccept = document.getElementById('cookie-banner-accept');
  if (cookieBanner) {
    let accepted = false;
    try {
      accepted = window.localStorage.getItem('ghosttalk_cookie_consent') === 'accepted';
    } catch {}
    if (!accepted) {
      cookieBanner.hidden = false;
    }
    if (cookieAccept) {
      cookieAccept.addEventListener('click', () => {
        cookieBanner.hidden = true;
        try { window.localStorage.setItem('ghosttalk_cookie_consent', 'accepted'); } catch {}
      });
    }
  }

  void loadStatus();
    });
  }

  const downloadPopup = document.getElementById('download-popup');
  const downloadPopupClose = document.getElementById('download-popup-close');
  if (downloadPopup) {
    try {
      if (window.sessionStorage.getItem('ghosttalk_download_popup_closed') === '1') {
        downloadPopup.hidden = true;
      }
    } catch {}
    if (downloadPopupClose) {
      downloadPopupClose.addEventListener('click', () => {
        downloadPopup.hidden = true;
        try { window.sessionStorage.setItem('ghosttalk_download_popup_closed', '1'); } catch {}
      });
    }
  }

  if (document.body && document.body.dataset.initialSection === 'pricing') {
    const pricingEl = document.getElementById('pricing');
    if (pricingEl) pricingEl.scrollIntoView();
  } else if (document.body && document.body.dataset.initialSection === 'download') {
    const downloadEl = document.getElementById('download');
    if (downloadEl) downloadEl.scrollIntoView();
  }

  const cookieBanner = document.getElementById('cookie-banner');
  const cookieAccept = document.getElementById('cookie-banner-accept');
  if (cookieBanner) {
    let accepted = false;
    try {
      accepted = window.localStorage.getItem('ghosttalk_cookie_consent') === 'accepted';
    } catch {}
    if (!accepted) {
      cookieBanner.hidden = false;
    }
    if (cookieAccept) {
      cookieAccept.addEventListener('click', () => {
        cookieBanner.hidden = true;
        try { window.localStorage.setItem('ghosttalk_cookie_consent', 'accepted'); } catch {}
      });
    }
  }

  void loadStatus();
})();
`;
