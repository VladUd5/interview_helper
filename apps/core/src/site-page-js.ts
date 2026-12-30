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

  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
  const mathEl = (tag, children) => {
    const node = document.createElementNS(MATH_NS, tag);
    for (const child of children) {
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  };
  const buildFormula = (kind) => {
    if (kind === 'nlogn') {
      const m = mathEl('math', [
        mathEl('mi', ['O']), mathEl('mo', ['(']), mathEl('mi', ['N']),
        mathEl('mo', ['\u2062']), mathEl('mi', ['log']), mathEl('mo', ['\u2061']),
        mathEl('mi', ['N']), mathEl('mo', [')']),
      ]);
      m.setAttribute('display', 'inline');
      m.classList.add('math-inline');
      return m;
    }
    if (kind === 'collision') {
      const frac = mathEl('mfrac', [
        mathEl('mrow', [mathEl('mo', ['-']), mathEl('msup', [mathEl('mi', ['k']), mathEl('mn', ['2'])])]),
        mathEl('mrow', [mathEl('mn', ['2']), mathEl('mi', ['N'])]),
      ]);
      const m = mathEl('math', [
        mathEl('mi', ['P']), mathEl('mo', ['(']), mathEl('mtext', ['collision']), mathEl('mo', [')']),
        mathEl('mo', ['\u2248']), mathEl('mn', ['1']), mathEl('mo', ['\u2212']),
        mathEl('msup', [mathEl('mi', ['e']), frac]),
      ]);
      m.setAttribute('display', 'block');
      return m;
    }
    if (kind === 'rag-latency') {
      const m = mathEl('math', [
        mathEl('msub', [mathEl('mi', ['T']), mathEl('mtext', ['total'])]),
        mathEl('mo', ['=']),
        mathEl('msub', [mathEl('mi', ['T']), mathEl('mtext', ['RAG'])]),
        mathEl('mo', ['+']),
        mathEl('msub', [mathEl('mi', ['T']), mathEl('mtext', ['TTFT'])]),
      ]);
      m.setAttribute('display', 'block');
      return m;
    }
    if (kind === 'sql-scan') {
      const frac = mathEl('mfrac', [
        mathEl('mrow', [mathEl('mi', ['R']), mathEl('mo', ['\u22c5']), mathEl('msub', [mathEl('mi', ['S']), mathEl('mtext', ['row'])])]),
        mathEl('msub', [mathEl('mi', ['B']), mathEl('mtext', ['io'])]),
      ]);
      const m = mathEl('math', [
        mathEl('msub', [mathEl('mi', ['T']), mathEl('mtext', ['scan'])]),
        mathEl('mo', ['=']), frac,
      ]);
      m.setAttribute('display', 'block');
      return m;
    }
    const m = mathEl('math', [
      mathEl('mi', ['O']), mathEl('mo', ['(']), mathEl('mi', ['log']),
      mathEl('mo', ['\u2061']), mathEl('mi', ['N']), mathEl('mo', ['+']),
      mathEl('mi', ['k']), mathEl('mo', [')']),
    ]);
    m.setAttribute('display', 'inline');
    m.classList.add('math-inline');
    return m;
  };

  const scenarios = [
    {
      title: 'Интервью · Алгоритмы и System Design',
      bgTitle: '// System Design: Sharded PostgreSQL Cluster',
      bgCode: [
        'CREATE TABLE outbox (',
        '  id uuid PRIMARY KEY,',
        '  tenant_id bigint NOT NULL,',
        '  event_type text NOT NULL,',
        '  payload jsonb,',
        '  created_at timestamptz DEFAULT now()',
        ');',
        '',
        'CREATE INDEX outbox_tenant_idx',
        '  ON outbox (tenant_id, created_at);',
      ].join('\n'),
      interviewer: 'Как сохранить согласованность между шардами PostgreSQL и оценить риск коллизий ключей при сортировке батчей?',
      user: 'Думаю про ключ шардирования по tenant_id и транзакционный Outbox…',
      ragMatched: ['проекты.md'],
      ragSnippetOn: 'проекты.md · «Outbox-ретранслятор партиционирован по tenant_id, дедупликация по idempotency_key.»',
      ragSnippetOff: 'Поиск по файлам выключен — ответ строится без привязки к вашим документам.',
      answers: {
        detailed: () => [
          { type: 'p', text: 'Разделяйте запись и публикацию через Transactional Outbox в пределах одного шарда по tenant_id, а сортировку слияния по батчам ведите за ', inlineFormula: 'nlogn', tail: '.' },
          { type: 'formula', kind: 'collision', caption: 'Оценка вероятности коллизии хэш-ключей (k ключей, N слотов):' },
          { type: 'code', lang: 'SQL · Идемпотентный Outbox', code: 'INSERT INTO processed_events (event_id, tenant_id)\nVALUES ($1, $2)\nON CONFLICT (event_id) DO NOTHING;' },
        ],
        short: () => [
          { type: 'p', text: 'Коротко: один шард = одна транзакция (бизнес-таблица + outbox). На стороне консьюмера — идемпотентность через уникальный event_id и сортировка слияния ', inlineFormula: 'nlogn', tail: '.' },
          { type: 'formula', kind: 'collision' },
        ],
        code: () => [
          { type: 'p', text: 'Минимальный паттерн атомарной записи и идемпотентного чтения без распределённых 2PC-блокировок:' },
          { type: 'code', lang: 'SQL · Outbox + Consumer', code: 'BEGIN;\nINSERT INTO orders (id, tenant_id, total) VALUES ($1, $2, $3);\nINSERT INTO outbox (id, tenant_id, event_type, payload)\n  VALUES (gen_random_uuid(), $2, \'order.created\', $4);\nCOMMIT;\n\n-- На воркере: SELECT ... FOR UPDATE SKIP LOCKED LIMIT 100;' },
        ],
        simple: () => [
          { type: 'p', text: 'Простыми словами: не пытайтесь коммитить сразу в два шарда. Сохраняйте событие в таблицу outbox в той же базе, а фоновый воркер доставит его дальше.' },
          { type: 'list', items: [
            'Если сообщение придёт дважды — таблица processed_events отбросит дубль.',
            'Ключ tenant_id держит все данные одного клиента на одном шарде.',
          ] },
        ],
      },
    },
    {
      title: 'Интервью · Опыт и архитектура (RAG)',
      bgTitle: '// Контекст кандидата: резюме.pdf · кейсы.docx · проекты.md',
      bgCode: [
        '## Кейс: миграция биллинга (кейсы.docx)',
        '- Команда: 6 инженеров, 16 шардов PostgreSQL',
        '- Узкое место: блокировки при пиковой нагрузке',
        '- Результат: p99 снижен с 420 мс до 85 мс',
        '- Простой при переключении: 0 минут (dual-write)',
      ].join('\n'),
      interviewer: 'Расскажите про самый сложный архитектурный кейс из вашего опыта: какая была метрика и что изменили?',
      user: 'У нас был проект с переходом на шардирование и снижением хвостовых задержек…',
      ragMatched: ['кейсы.docx', 'резюме.pdf'],
      ragSnippetOn: 'кейсы.docx §2 · «Перевели биллинг на 16 шардов и Outbox: p99 упал с 420 мс до 85 мс при 0 мин простоя.»',
      ragSnippetOff: 'RAG выключен — ответ общий, без фактов и метрик из резюме.pdf и кейсы.docx.',
      answers: {
        detailed: (ragOn) => ragOn ? [
          { type: 'p', text: 'По данным из кейсы.docx и резюме.pdf: опишите миграцию биллинга на 16 шардов PostgreSQL (команда 6 инженеров).' },
          { type: 'list', items: [
            'Проблема: рост блокировок на общей таблице проводок, p99 достигал 420 мс.',
            'Решение: вынесли события в Transactional Outbox и сделали переезд через dual-write с 0 минут простоя.',
            'Итог: p99 снизился до 85 мс, пропускная способность выросла в 3.4 раза.',
          ] },
          { type: 'formula', kind: 'rag-latency', caption: 'Бюджет времени ответа с локальным RAG-поиском:' },
        ] : [
          { type: 'p', text: 'Ответьте по структуре STAR: контекст задачи, узкое место, принятое архитектурное решение и измеримый результат.' },
          { type: 'list', items: [
            'Назовите исходную проблему (задержки, блокировки или отказоустойчивость).',
            'Объясните, какие альтернативы рассматривали и почему выбрали итоговый вариант.',
            'Включите RAG по файлам выше, чтобы подставить точные цифры из резюме.pdf и кейсы.docx.',
          ] },
        ],
        short: (ragOn) => ragOn ? [
          { type: 'p', text: 'Коротко (из кейсы.docx): перевели биллинг на 16 шардов + Outbox через dual-write без простоя — p99 упал с 420 мс до 85 мс.' },
        ] : [
          { type: 'p', text: 'Коротко (общий шаблон): назовите систему, ключевое узкое место, главный компромисс и финальную метрику до/после.' },
        ],
        code: (ragOn) => [
          { type: 'p', text: ragOn ? 'Пример проверки консистентности из кейсы.docx во время dual-write:' : 'Общий шаблон фоновой сверки данных при миграции:' },
          { type: 'code', lang: 'SQL · Сверка dual-write', code: 'SELECT count(*) AS diff_rows\nFROM legacy_ledger l\nLEFT JOIN sharded_ledger s ON s.id = l.id\nWHERE l.updated_at >= now() - interval \'15 minutes\'\n  AND s.id IS NULL;' },
        ],
        simple: (ragOn) => [
          { type: 'p', text: ragOn ? 'Простыми словами: база перестала справляться с пиками. Вы разделили данные по клиентам на 16 частей и перенесли трафик незаметно для пользователей — задержки упали почти в 5 раз.' : 'Простыми словами: расскажите историю в три шага — что тормозило, что вы поменяли и как это помогло бизнесу.' },
        ],
      },
    },
    {
      title: 'Интервью · Разбор экрана (SQL и багфикс)',
      bgTitle: '// Снимок экрана: медленный SQL-запрос (OFFSET 200000)',
      bgCode: [
        '-- Проблемный запрос с экрана:',
        'SELECT id, title, created_at',
        'FROM interview_events',
        'WHERE tenant_id = $1',
        'ORDER BY created_at DESC',
        'LIMIT 50 OFFSET 200000;',
        '-- Seq Scan: ~1.8s на 4M строк',
      ].join('\n'),
      interviewer: 'Посмотрите на экран: этот запрос тормозит на глубоких страницах. В чём причина и как переписать?',
      user: 'Вижу OFFSET 200000 — база сканирует и отбрасывает все предыдущие строки…',
      ragMatched: ['проекты.md'],
      ragSnippetOn: 'проекты.md · «Для лент событий используем keyset-пагинацию по (tenant_id, created_at DESC, id DESC).»',
      ragSnippetOff: 'Анализ идёт только по снимку экрана без подсказок из ваших заметок.',
      answers: {
        detailed: () => [
          { type: 'p', text: 'На экране классическая проблема OFFSET-пагинации: PostgreSQL читает 200 050 строк и отбрасывает 200 000. Замените на keyset-пагинацию с составным индексом — сложность станет ', inlineFormula: 'lognk', tail: '.' },
          { type: 'formula', kind: 'sql-scan', caption: 'Оценка времени полного сканирования при OFFSET:' },
          { type: 'code', lang: 'SQL · Исправленный keyset-запрос', code: 'CREATE INDEX CONCURRENTLY events_keyset_idx\n  ON interview_events (tenant_id, created_at DESC, id DESC);\n\nSELECT id, title, created_at FROM interview_events\nWHERE tenant_id = $1 AND (created_at, id) < ($2, $3)\nORDER BY created_at DESC, id DESC LIMIT 50;' },
        ],
        short: () => [
          { type: 'p', text: 'Коротко: уберите OFFSET — он линейно деградирует. Перейдите на курсор (created_at, id) < ($2, $3) и составной индекс, чтобы получить ', inlineFormula: 'lognk', tail: '.' },
        ],
        code: () => [
          { type: 'p', text: 'Готовый патч индекса и запроса без блокировки таблицы:' },
          { type: 'code', lang: 'SQL · Патч', code: 'CREATE INDEX CONCURRENTLY events_keyset_idx\n  ON interview_events (tenant_id, created_at DESC, id DESC);\n\nSELECT id, title, created_at FROM interview_events\nWHERE tenant_id = $1 AND (created_at, id) < ($2, $3)\nORDER BY created_at DESC, id DESC LIMIT 50;' },
        ],
        simple: () => [
          { type: 'p', text: 'Простыми словами: OFFSET заставляет базу каждый раз перелистывать 200 тысяч записей с самого начала. Курсор (keyset) запоминает последнюю показанную строку и сразу прыгает к следующей.' },
        ],
      },
    },
  ];

  const overlay = byId('demo-overlay');
  const sharedBox = byId('demo-shared');
  const demoTitle = byId('demo-title');
  const bgTitle = byId('demo-bg-title');
  const bgPre = byId('demo-bg-pre');
  const trInterviewer = byId('demo-tr-interviewer');
  const trUser = byId('demo-tr-user');
  const ragToggle = byId('demo-rag-toggle');
  const ragLatency = byId('demo-rag-latency');
  const ragSnippet = byId('demo-rag-snippet');
  const streamState = byId('demo-stream-state');
  const answerBody = byId('demo-answer-body');
  const modelLatencyEl = byId('demo-model-latency');
  const stealthBtn = byId('demo-stealth');
  const stealthBadge = byId('demo-stealth-badge');
  const pauseBtn = byId('demo-pause');
  const demoLiveStatus = byId('demo-live-status');
  const tabButtons = Array.from(document.querySelectorAll('.demo-tab'));
  const opacityButtons = Array.from(document.querySelectorAll('.opacity-btn'));
  const modelButtons = Array.from(document.querySelectorAll('.model-btn'));
  const actionButtons = Array.from(document.querySelectorAll('.action-btn'));
  const ragFileBadges = Array.from(document.querySelectorAll('.rag-file'));

  const demoTimers = new Set();
  const clearDemoTimers = () => {
    for (const id of demoTimers) clearTimeout(id);
    demoTimers.clear();
  };
  const scheduleDemo = (fn, delay) => {
    const id = setTimeout(() => {
      demoTimers.delete(id);
      fn();
    }, delay);
    demoTimers.add(id);
    return id;
  };

  let scenarioIndex = 0;
  let activeAction = 'detailed';
  let ragEnabled = true;
  let modelMode = 'fast';
  let paused = false;
  let liveFastMs = null;
  let liveAccurateMs = null;
  let streamQueue = [];
  let streamPos = 0;
  let currentAnswerBlocks = [];

  const prefersReducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const setStreamIndicator = (state, label) => {
    streamState.dataset.state = state;
    const span = streamState.querySelector('span');
    if (span) span.textContent = label;
  };

  const updateLatencyMetrics = () => {
    const ragMs = ragEnabled ? 120 : 0;
    const baseFast = liveFastMs !== null ? liveFastMs : 480;
    const baseAcc = liveAccurateMs !== null ? liveAccurateMs : 1150;
    const base = modelMode === 'fast' ? baseFast : baseAcc;
    const total = base + ragMs;
    const liveMark = liveFastMs !== null ? ' (live)' : '';
    modelLatencyEl.textContent = 'TTFT ~' + base.toLocaleString('ru-RU') + ' мс' + liveMark + ' · итог ~' + total.toLocaleString('ru-RU') + ' мс';
    ragLatency.dataset.ragState = ragEnabled ? 'on' : 'off';
    ragLatency.textContent = ragEnabled ? '+120 мс · Минимальное влияние' : '+0 мс · Без поиска по файлам';
  };

  const updateRagView = () => {
    const sc = scenarios[scenarioIndex];
    overlay.dataset.rag = ragEnabled ? 'on' : 'off';
    ragToggle.setAttribute('aria-pressed', String(ragEnabled));
    const span = ragToggle.querySelector('span');
    if (span) span.textContent = ragEnabled ? 'RAG по файлам: Вкл' : 'RAG по файлам: Выкл';
    for (const badge of ragFileBadges) {
      const matched = ragEnabled && sc.ragMatched.includes(badge.dataset.file);
      badge.dataset.matched = matched ? 'true' : 'false';
    }
    ragSnippet.textContent = ragEnabled ? sc.ragSnippetOn : sc.ragSnippetOff;
    updateLatencyMetrics();
  };

  const createCodeBlock = (block) => {
    const wrap = document.createElement('div');
    wrap.className = 'demo-code-block';
    const head = document.createElement('div');
    head.className = 'demo-code-head';
    const lang = document.createElement('span');
    lang.textContent = block.lang;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'chip';
    copyBtn.textContent = 'Копировать';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(block.code);
        copyBtn.textContent = 'Скопировано';
      } catch {
        copyBtn.textContent = 'Выделите код';
      }
      scheduleDemo(() => { copyBtn.textContent = 'Копировать'; }, 2000);
    });
    head.append(lang, copyBtn);
    const pre = document.createElement('pre');
    pre.textContent = block.code;
    wrap.append(head, pre);
    return wrap;
  };

  const createAnswerBlockNode = (block) => {
    if (block.type === 'p') {
      const p = document.createElement('p');
      p.append(document.createTextNode(block.text));
      if (block.inlineFormula) p.append(buildFormula(block.inlineFormula));
      if (block.tail) p.append(document.createTextNode(block.tail));
      return p;
    }
    if (block.type === 'formula') {
      const box = document.createElement('div');
      box.className = 'math-block';
      if (block.caption) {
        const cap = document.createElement('div');
        cap.textContent = block.caption;
        box.append(cap);
      }
      box.append(buildFormula(block.kind));
      return box;
    }
    if (block.type === 'code') return createCodeBlock(block);
    const ul = document.createElement('ul');
    for (const item of block.items) {
      const li = document.createElement('li');
      li.textContent = item;
      ul.append(li);
    }
    return ul;
  };

  const renderInstantAnswer = () => {
    clearDemoTimers();
    paused = false;
    pauseBtn.setAttribute('aria-pressed', 'false');
    pauseBtn.textContent = 'Пауза';
    const sc = scenarios[scenarioIndex];
    trInterviewer.textContent = sc.interviewer;
    trUser.textContent = sc.user;
    answerBody.replaceChildren();
    for (const block of currentAnswerBlocks) {
      answerBody.append(createAnswerBlockNode(block));
    }
    setStreamIndicator('done', 'Готово');
  };

  const pumpStream = () => {
    if (paused) return;
    if (streamPos >= streamQueue.length) {
      setStreamIndicator('done', 'Готово');
      return;
    }
    const step = streamQueue[streamPos++];
    step.run();
    scheduleDemo(pumpStream, step.delay);
  };

  const startScenarioStream = (instant = false) => {
    clearDemoTimers();
    paused = false;
    pauseBtn.setAttribute('aria-pressed', 'false');
    pauseBtn.textContent = 'Пауза';
    const sc = scenarios[scenarioIndex];
    const factory = sc.answers[activeAction] || sc.answers.detailed;
    currentAnswerBlocks = factory(ragEnabled);

    if (instant || prefersReducedMotion()) {
      renderInstantAnswer();
      return;
    }

    trInterviewer.textContent = '';
    trUser.textContent = '';
    answerBody.replaceChildren();
    setStreamIndicator('streaming', 'Стриминг…');

    streamQueue = [];
    const words = sc.interviewer.split(' ');
    const chunkSize = 4;
    for (let i = 0; i < words.length; i += chunkSize) {
      const slice = words.slice(0, i + chunkSize).join(' ');
      streamQueue.push({ delay: 95, run: () => { trInterviewer.textContent = slice; } });
    }
    streamQueue.push({ delay: 160, run: () => { trUser.textContent = sc.user; } });

    for (const block of currentAnswerBlocks) {
      if (block.type === 'p') {
        const p = document.createElement('p');
        const pWords = block.text.split(' ');
        const stepSize = 5;
        streamQueue.push({ delay: 120, run: () => { answerBody.append(p); } });
        for (let i = 0; i < pWords.length; i += stepSize) {
          const textPart = pWords.slice(0, i + stepSize).join(' ');
          const isLast = i + stepSize >= pWords.length;
          streamQueue.push({
            delay: 75,
            run: () => {
              p.replaceChildren(document.createTextNode(textPart));
              if (isLast && block.inlineFormula) p.append(buildFormula(block.inlineFormula));
              if (isLast && block.tail) p.append(document.createTextNode(block.tail));
            },
          });
        }
      } else {
        streamQueue.push({ delay: 150, run: () => { answerBody.append(createAnswerBlockNode(block)); } });
      }
    }

    streamPos = 0;
    pumpStream();
  };

  const selectScenario = (index, instant = false) => {
    scenarioIndex = (index + scenarios.length) % scenarios.length;
    const sc = scenarios[scenarioIndex];
    demoTitle.textContent = sc.title;
    bgTitle.textContent = sc.bgTitle;
    bgPre.textContent = sc.bgCode;
    byId('example-count').textContent = 'Сценарий ' + (scenarioIndex + 1) + ' из ' + scenarios.length;
    for (const tab of tabButtons) {
      tab.setAttribute('aria-selected', String(Number(tab.dataset.scenario) === scenarioIndex));
    }
    updateRagView();
    startScenarioStream(instant);
  };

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

  for (const tab of tabButtons) {
    tab.addEventListener('click', () => selectScenario(Number(tab.dataset.scenario)));
  }
  byId('next-example').addEventListener('click', () => selectScenario(scenarioIndex + 1));
  byId('previous-example').addEventListener('click', () => selectScenario(scenarioIndex - 1));

  pauseBtn.addEventListener('click', () => {
    if (streamState.dataset.state === 'done') return;
    paused = !paused;
    pauseBtn.setAttribute('aria-pressed', String(paused));
    pauseBtn.textContent = paused ? 'Продолжить' : 'Пауза';
    if (paused) {
      clearDemoTimers();
      setStreamIndicator('paused', 'Пауза');
    } else {
      setStreamIndicator('streaming', 'Стриминг…');
      pumpStream();
    }
  });
  byId('demo-instant').addEventListener('click', renderInstantAnswer);
  byId('demo-replay').addEventListener('click', () => startScenarioStream(false));

  for (const btn of actionButtons) {
    btn.addEventListener('click', () => {
      activeAction = btn.dataset.action || 'detailed';
      for (const other of actionButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      startScenarioStream(false);
    });
  }

  for (const btn of opacityButtons) {
    btn.addEventListener('click', () => {
      const val = btn.dataset.opacityVal || '100';
      overlay.dataset.opacity = val;
      for (const other of opacityButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
    });
  }

  stealthBtn.addEventListener('click', () => {
    const hiddenFromCapture = stealthBtn.getAttribute('aria-pressed') !== 'true';
    stealthBtn.setAttribute('aria-pressed', String(hiddenFromCapture));
    const state = hiddenFromCapture ? 'hidden' : 'visible';
    overlay.dataset.stealth = state;
    sharedBox.dataset.stealth = state;
    const span = stealthBtn.querySelector('span');
    if (span) span.textContent = hiddenFromCapture ? 'Скрыт от захвата' : 'Виден на экране';
    stealthBadge.textContent = hiddenFromCapture ? 'Скрыт от захвата · X11' : 'Виден при захвате экрана';
  });

  for (const btn of modelButtons) {
    btn.addEventListener('click', () => {
      modelMode = btn.dataset.modelVal === 'accurate' ? 'accurate' : 'fast';
      overlay.dataset.model = modelMode;
      for (const other of modelButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      updateLatencyMetrics();
    });
  }

  ragToggle.addEventListener('click', () => {
    ragEnabled = !ragEnabled;
    updateRagView();
    startScenarioStream(true);
  });

  function showCall(active) {
    const demoTabs = one('.demo-tabs');
    if (demoTabs) demoTabs.hidden = !active;
    byId('call-grid').hidden = byId('demo-controls').hidden = !active;
    byId('call-ended').hidden = active;
    if (!active) {
      clearDemoTimers();
    } else {
      for (const button of document.querySelectorAll('.toggle[aria-pressed="false"]')) button.click();
      selectScenario(0);
    }
    byId(active ? 'next-example' : 'restart').focus({ preventScroll: true });
  }
  byId('end-demo').addEventListener('click', () => showCall(false));
  byId('restart').addEventListener('click', () => showCall(true));
  selectScenario(0, prefersReducedMotion());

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
      const measuredText = models
        .filter((row) => row.kind === 'text' && typeof row.latencyMs === 'number' && Number.isFinite(row.latencyMs))
        .map((row) => row.latencyMs)
        .sort((a, b) => a - b);
      if (measuredText.length > 0) {
        liveFastMs = measuredText[0];
        liveAccurateMs = measuredText.length > 1 ? measuredText[measuredText.length - 1] : Math.round(measuredText[0] * 1.6);
      } else {
        liveFastMs = null;
        liveAccurateMs = null;
      }
      updateLatencyMetrics();
      if (demoLiveStatus) {
        demoLiveStatus.dataset.status = state;
        const liveSpan = demoLiveStatus.querySelector('span');
        const shortLabels = { green: 'API: в норме', yellow: 'API: задержки', red: 'API: есть сбои', unknown: 'API: мало замеров' };
        if (liveSpan) {
          liveSpan.textContent = liveFastMs !== null
            ? shortLabels[state] + ' · ' + liveFastMs.toLocaleString('ru-RU') + ' мс'
            : shortLabels[state];
        }
      }
      draw();
    } catch {
      models = [];
      liveFastMs = null;
      liveAccurateMs = null;
      updateLatencyMetrics();
      if (demoLiveStatus) {
        demoLiveStatus.dataset.status = 'unknown';
        const liveSpan = demoLiveStatus.querySelector('span');
        if (liveSpan) liveSpan.textContent = 'API: статус недоступен';
      }
      draw();
      byId('status-location').textContent = '';
      status.dataset.status = 'unknown';
      status.textContent = 'Статус недоступен. Повторите запрос.';
    } finally { clearTimeout(timeout); refresh.disabled = false; active = undefined; }
  };
  refresh.addEventListener('click', load);
  const timer = setInterval(() => { if (!document.hidden) void load(); }, 60000);
  window.addEventListener('pagehide', () => { clearDemoTimers(); clearInterval(timer); clearTimeout(copyTimer); active?.abort(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted) void load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void load(); });
  void load();
})();`;
