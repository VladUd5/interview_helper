import { readFileSync } from 'node:fs';
import type { CommercialPlan, CommercialPolicy } from './commercial-policy.js';
import type { DesktopDownload } from './desktop-release.js';

const iconNames = ['download', 'arrow-right', 'microphone', 'microphone-off', 'video', 'video-off',
  'screen-share', 'screen-share-off', 'device-desktop-off', 'waveform', 'check', 'checklist',
  'shield-lock', 'copy', 'refresh', 'menu-2', 'x', 'arrows-maximize', 'player-play',
  'file-type-pdf', 'circle-check', 'arrow-left'] as const;
// Unmodified Tabler outline icons; MIT notice in assets/tabler-LICENSE.txt.
// Only the local library is inlined, never user input or server responses.
const icons = new Map(iconNames.map(name => [
  name, readFileSync(new URL('../assets/icons/' + name + '.svg', import.meta.url), 'utf8')
    .replace('<svg', '<svg aria-hidden="true" focusable="false"'),
]));
const icon = (name: typeof iconNames[number]) => icons.get(name)!;
function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
const brand = `<a href="/" class="brand" aria-label="GhostTalk — главная"><img src="/assets/ghosttalk-avatar.jpg" alt="" width="36" height="36">GhostTalk</a>`;
const links = `<a href="/#overview">Обзор</a><a href="/#features">Возможности</a><a href="/#download">Скачать</a><a href="/#pricing">Тарифы</a><a href="/#status">Статус</a>`;
const header = `<a class="skip" href="#content">К содержанию</a>
<header class="site-header"><div class="wide header-inner">
  ${brand}
  <nav id="navigation" aria-label="Разделы сайта">${links}</nav>
  <a class="btn primary small" href="/cabinet/">Войти в кабинет</a>
  <button type="button" class="tool menu" id="menu" aria-label="Меню" aria-expanded="false" aria-controls="navigation">${icon('menu-2')}${icon('x')}</button>
</div></header>`;
function footer(policy: CommercialPolicy) {
  return `<footer class="site-footer"><div class="wide">
  <div class="footer-row">${brand}<span>© ${new Date().getFullYear()} GhostTalk</span>
    <nav aria-label="Навигация в подвале">${links}<a class="accent" href="/cabinet/">Кабинет</a></nav>
  </div>
  <div class="footer-row legal-links">
    <a href="/privacy">Конфиденциальность</a><a href="/terms">Условия использования</a><a href="/refunds">Возвраты</a>
    ${policy.supportEmail ? `<a href="mailto:${escape(policy.supportEmail)}">Поддержка: ${escape(policy.supportEmail)}</a>` : ''}
  </div>
</div></footer>
<aside id="cookie-banner" hidden aria-label="Использование cookie"><span>Для входа в кабинет нужны cookie. <a href="/privacy">Подробнее</a></span>
<button type="button" id="cookie-banner-accept">Понятно</button></aside>`;
}
function documentPage(title: string, content: string, policy: CommercialPolicy, section?: string): string {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#080c14">
<meta name="description" content="GhostTalk для Linux: подсказки во время интервью по вашим материалам, два канала речи и разбор по стенограмме в личном кабинете.">
<title>${escape(title)} · GhostTalk</title>
<link rel="icon" href="/assets/ghosttalk-avatar.jpg">
<link rel="stylesheet" href="/site/style.css">
<script src="/site/app.js" defer></script>
</head>
<body${section ? ` data-initial-section="${section}"` : ''}>
${header}
<main id="content">${content}</main>
${footer(policy)}
</body></html>`;
}

const demo = `<section class="demo" aria-label="Интерактивный пример созвона">
  <div class="mascot">
    <img class="mascot-ghost" src="/assets/mascot.webp" width="178" height="178" alt="Маскот GhostTalk — привидение в синих наушниках">
    <svg class="mascot-bubble" viewBox="0 0 12 10" shape-rendering="crispEdges" aria-hidden="true">
      <path fill="#ffffff" d="M2 1h8v1h1v5h-1v1H4v1H3v1H2V8H1V2h1V1z"/>
      <rect class="mascot-dot" x="2.5" y="4" width="1.5" height="1.5" fill="#60a5fa"/>
      <rect class="mascot-dot" x="5.25" y="4" width="1.5" height="1.5" fill="#60a5fa"/>
      <rect class="mascot-dot" x="8" y="4" width="1.5" height="1.5" fill="#60a5fa"/>
    </svg>
  </div>
  <header class="demo-head">
    <div class="lights" aria-hidden="true"><i></i><i></i><i></i></div>
    <span class="demo-title" id="demo-title">Интервью · Алгоритмы и System Design</span>
    <div class="demo-head-meta">
      <span class="pill demo-live-pill" id="demo-live-status" data-status="unknown"><i class="dot"></i><span>API: проверяем…</span></span>
      <span class="pill demo-sim-pill">Локальная демо-симуляция · статус API живой</span>
    </div>
  </header>
  <div class="demo-tabs" role="tablist" aria-label="Сценарии демонстрации GhostTalk">
    <button type="button" class="demo-tab" role="tab" id="tab-scenario-0" data-scenario="0" aria-selected="true">01 · Алгоритмы и System Design</button>
    <button type="button" class="demo-tab" role="tab" id="tab-scenario-1" data-scenario="1" aria-selected="false">02 · Интервью + RAG по файлам</button>
    <button type="button" class="demo-tab" role="tab" id="tab-scenario-2" data-scenario="2" aria-selected="false">03 · Экран · SQL и багфикс</button>
  </div>
  <div class="call-grid" id="call-grid">
    <div class="caller">
      <img class="video" src="/assets/interviewer.webp" width="1337" height="1177" alt="Собеседник в демонстрационном звонке">
      <div class="video-off" hidden>${icon('video-off')}<span>Камера выключена</span></div>
      <span class="who">Алексей · Интервьюер</span>
      <span class="speaking">${icon('waveform')}<span>Говорит</span></span>
    </div>
    <div class="shared" id="demo-shared" data-stealth="hidden">
      <div class="code" aria-hidden="true">
        <span id="demo-bg-title">// System Design: Sharded PostgreSQL Cluster</span>
        <pre id="demo-bg-pre">CREATE TABLE outbox (
  id uuid PRIMARY KEY,
  tenant_id bigint NOT NULL,
  event_type text NOT NULL,
  payload jsonb,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX outbox_tenant_idx
  ON outbox (tenant_id, created_at);</pre>
      </div>
      <div class="demo-overlay" id="demo-overlay" data-opacity="100" data-stealth="hidden" data-rag="on" data-model="fast" aria-label="Интерактивный оверлей GhostTalk">
        <div class="overlay-bar">
          <div class="overlay-brand">
            <span class="overlay-name">GhostTalk · Фокус</span>
            <span class="overlay-stealth-badge" id="demo-stealth-badge">Скрыт от захвата · X11</span>
          </div>
          <div class="overlay-playback">
            <button type="button" class="chip" id="demo-pause" aria-pressed="false">Пауза</button>
            <button type="button" class="chip" id="demo-instant">Сразу ответ</button>
            <button type="button" class="chip" id="demo-replay">${icon('refresh')}<span>Повторить</span></button>
          </div>
        </div>
        <div class="overlay-modes">
          <div class="mode-group">
            <button type="button" class="chip mode-chip" id="demo-stealth" aria-pressed="true" title="Переключить режим скрытия окна от захвата экрана">${icon('device-desktop-off')}<span>Скрыт от захвата</span></button>
            <div class="segmented" role="group" aria-label="Прозрачность оверлея">
              <button type="button" class="chip opacity-btn" data-opacity-val="100" aria-pressed="true">100%</button>
              <button type="button" class="chip opacity-btn" data-opacity-val="75" aria-pressed="false">75%</button>
              <button type="button" class="chip opacity-btn" data-opacity-val="50" aria-pressed="false">50%</button>
            </div>
          </div>
          <div class="mode-group">
            <div class="segmented" role="group" aria-label="Режим модели">
              <button type="button" class="chip model-btn" data-model-val="fast" aria-pressed="true">Быстрая</button>
              <button type="button" class="chip model-btn" data-model-val="accurate" aria-pressed="false">Точная</button>
            </div>
            <span class="latency-pill" id="demo-model-latency" aria-live="polite">TTFT ~480 мс · итог ~600 мс</span>
          </div>
          <div class="mode-group">
            <button type="button" class="chip mode-chip" id="demo-rag-toggle" aria-pressed="true">${icon('file-type-pdf')}<span>RAG по файлам: Вкл</span></button>
            <span class="rag-latency" id="demo-rag-latency" data-rag-state="on">+120 мс · Минимальное влияние</span>
          </div>
        </div>
        <div class="overlay-transcript" aria-live="polite">
          <div class="tr-row tr-interviewer"><span class="tr-tag">01 · Собеседник</span><p id="demo-tr-interviewer">Как сохранить согласованность и оценить риск коллизий ключей при шардировании PostgreSQL?</p></div>
          <div class="tr-row tr-user"><span class="tr-tag">02 · Вы</span><p id="demo-tr-user">Нужен детерминированный ключ шардирования и транзакционный Outbox…</p></div>
        </div>
        <div class="overlay-rag-box" id="demo-rag-box">
          <div class="rag-files" aria-label="Подключённые файлы контекста">
            <span class="rag-file" data-file="резюме.pdf">резюме.pdf</span>
            <span class="rag-file" data-file="кейсы.docx">кейсы.docx</span>
            <span class="rag-file" data-file="проекты.md">проекты.md</span>
          </div>
          <p class="rag-snippet" id="demo-rag-snippet">кейсы.docx §2 · Подключён контекст проекта для конкретных цифр и примеров.</p>
        </div>
        <div class="overlay-answer" id="demo-answer">
          <div class="answer-head">
            <span class="answer-label">Подсказка GhostTalk</span>
            <span class="stream-state" id="demo-stream-state" data-state="done"><i class="dot"></i><span>Готово</span></span>
          </div>
          <div class="answer-body" id="demo-answer-body" aria-live="polite">
            <p>Используйте транзакционный Outbox в рамках одного шарда по ключу tenant_id и идемпотентную обработку событий на стороне консьюмера.</p>
          </div>
        </div>
        <div class="overlay-actions" role="group" aria-label="Быстрые действия">
          <button type="button" class="chip action-btn" data-action="short" aria-pressed="false">Короче</button>
          <button type="button" class="chip action-btn" data-action="detailed" aria-pressed="true">Подробнее</button>
          <button type="button" class="chip action-btn" data-action="code" aria-pressed="false">Пример кода</button>
          <button type="button" class="chip action-btn" data-action="simple" aria-pressed="false">Объясни проще</button>
        </div>
      </div>
    </div>
  </div>
  <div id="call-ended" class="call-ended" hidden><p>Демонстрация завершена</p><button type="button" class="btn primary" id="restart">${icon('player-play')}Начать заново</button></div>
  <div class="demo-controls" id="demo-controls">
    <div class="example-pager"><button class="tool" type="button" id="previous-example" aria-label="Предыдущий сценарий">${icon('arrow-left')}</button>
      <span id="example-count" aria-live="polite">Сценарий 1 из 3</span>
      <button class="tool" type="button" id="next-example" aria-label="Следующий сценарий">${icon('arrow-right')}</button></div>
    <div class="call-tools">
      <button type="button" class="tool toggle" id="demo-mic" aria-label="Голос собеседника в примере" aria-pressed="true" title="Показать или скрыть активность голоса">${icon('microphone')}${icon('microphone-off')}</button>
      <button type="button" class="tool toggle" id="demo-video" aria-label="Видео в примере" aria-pressed="true" title="Показать или скрыть видео">${icon('video')}${icon('video-off')}</button>
      <button type="button" class="tool toggle" id="demo-share" aria-label="Демонстрация кода в примере" aria-pressed="true" title="Показать или скрыть редактор кода">${icon('screen-share')}${icon('screen-share-off')}</button>
      <button type="button" class="end" id="end-demo">Завершить</button>
    </div>
    <span class="device-note">Камера и микрофон не используются</span>
  </div>
</section>`;

const features = `<section class="wide section features" id="features">
  <div class="kicker">Возможности</div>
  <h2>До, во время и после интервью</h2>
  <div class="feature-grid">
    <article class="panel feature privacy"><span class="tag">Окно</span>
      <h3>Проверка перед показом экрана</h3>
      <p>GhostTalk проверяет, может ли система исключить окно из захвата. Результат зависит от окружения Linux и программы для звонков.</p>
      <div class="feature-screen">${icon('device-desktop-off')}<div><strong>Linux · X11</strong><span>Проверьте видимость перед звонком</span></div></div>
    </article>
    <article class="panel feature channels"><span class="tag">Речь</span>
      <h3>Два канала звука</h3>
      <p>Реплики собеседника и ваш голос идут раздельно. Включайте каналы по одному и читайте ответ по мере его появления.</p>
      <div class="feature-screen tracks"><span>01 · Собеседник ${icon('waveform')}</span><span>02 · Микрофон ${icon('waveform')}</span></div>
    </article>
    <article class="panel feature"><span class="tag">Материалы</span>
      <h3>Ответы по вашим файлам</h3>
      <p>Добавьте резюме и заметки о проектах. GhostTalk найдёт фрагменты, которые помогут ответить на вопрос.</p>
      <div class="file-list"><span>резюме.pdf</span><span>кейсы.docx</span><span>проекты.md</span></div>
    </article>
    <article class="panel feature"><span class="tag">Разбор</span>
      <h3>Обратная связь с примерами</h3>
      <p>Вернитесь к сложному вопросу и откройте в стенограмме реплику, на которой основана рекомендация.</p>
      <span class="detail">${icon('checklist')}Вопросы и ответы в истории</span>
    </article>
    <article class="panel feature"><span class="tag">Поиск работы · Бета</span>
      <h3>Помощник для hh.ru</h3>
      <p>Сравнивайте требования вакансий с опытом из резюме. Проверяйте текст отклика перед отправкой.</p>
      <span class="detail">${icon('shield-lock')}Вход через ваш браузер</span>
    </article>
  </div>
</section>`;

function downloadSection(file: DesktopDownload | null) {
  const size = file ? (file.bytes / 1_048_576).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) : '';
  return `<section class="wide section panel download" id="download">
    <div><span class="pill">Desktop${file ? ' · v' + file.version : ''} · Linux x64</span>
    <h2>Скачать приложение GhostTalk</h2>
    <p>Для Ubuntu и Debian с X11. Откройте пакет через установщик системы или выполните команду из папки загрузок.</p>
    ${file ? `<a class="btn primary" href="${file.downloadUrl}" download>${icon('download')}Скачать .deb · ${size} МБ</a>` :
      '<p class="not-available" role="status">Проверенный установщик пока недоступен.</p>'}</div>
    <div class="download-side">${file ? `<div class="terminal">
      <header>Терминал<button type="button" id="copy" class="chip">${icon('copy')}<span>Копировать</span></button></header>
      <code id="install">sudo apt install ./${file.filename}</code></div>
      <div class="bits"><span><i class="dot"></i>Linux x64 · X11</span><span>${file.signed ? 'Подписанный манифест' : 'Бета-версия'}</span></div>
      <details><summary>Контрольная сумма SHA-256</summary><code>${file.sha256}</code></details>` :
      '<div class="terminal"><header>Системные требования</header><code>Ubuntu / Debian · x86_64 · X11</code></div>'}
      <p class="hint">Другие системы и Wayland не поддерживаются.</p>
    </div>
  </section>`;
}

const planNames = { trial: 'Пробный', start: 'Старт', pro: 'Про' };
function planCard(plan: CommercialPlan, policy: CommercialPolicy) {
  const enabled = policy.mode === 'commercial' && plan.enabled;
  const available = enabled && (plan.key === 'trial' || policy.billingEnabled);
  const highlight = plan.key === 'start';
  const price = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', minimumFractionDigits: 0 }).format(plan.priceMinor / 100);
  const limits = plan.limits;
  const items = enabled ? [
    'Встречи: ' + Math.floor(limits.live_seconds / 60) + ' мин ' + (limits.live_seconds % 60 ? limits.live_seconds % 60 + ' с' : ''),
    'Тренировочные вопросы: ' + limits.practice_turns,
    'Разборы: ' + limits.review_jobs,
    'Документы: ' + limits.document_count,
    'Запросы по тексту: ' + limits.text_requests,
    'Запросы по снимку: ' + limits.vision_requests,
    'Поиск по материалам: ' + limits.embedding_requests,
  ] : ({
    trial: ['Знакомство с приложением', 'Вход через личный кабинет', 'Без привязки карты'],
    start: ['Подготовка к собеседованию', 'Подсказки во время встречи', 'Разбор ответов'],
    pro: ['Серия собеседований', 'Работа со своими документами', 'Сравнение результатов'],
  })[plan.key];
  return `<article class="panel plan${highlight ? ' featured' : ''}">
    <h3>${planNames[plan.key]}</h3>
    <div class="price">${enabled ? `${price} <span>за ${plan.durationDays} дн.</span>` :
      `<span>${plan.key === 'trial' && policy.mode === 'beta' ? 'Бета по приглашению' : 'Условия уточняются'}</span>`}</div>
    <ul>${items.map(item => `<li>${icon('check')}${item}</li>`).join('')}</ul>
    ${available || (policy.mode === 'beta' && plan.key === 'trial') ?
      `<a class="btn ${highlight ? 'primary' : 'secondary'}" href="/cabinet/#billing">${policy.mode === 'beta' ? 'Войти в кабинет' : 'Открыть в кабинете'}</a>` :
      '<span class="btn locked">Продажи закрыты</span>'}
  </article>`;
}

function pricingSection(policy: CommercialPolicy) {
  return `<section class="wide section pricing" id="pricing"><div class="kicker">Тарифы</div>
    <h2>${policy.billingEnabled ? 'Выберите доступ для подготовки' : 'Доступ к GhostTalk'}</h2>
    <p>${policy.billingEnabled ? 'Разовая оплата без автоматического продления.' :
      policy.mode === 'beta' ? 'Сейчас идёт закрытая бета. Платные тарифы пока недоступны.' : 'Платные тарифы пока недоступны.'}</p>
    <div class="plans">${Object.values(policy.plans).map(plan => planCard(plan, policy)).join('')}</div>
  </section>`;
}
const statusBar = `<section class="wide section panel telemetry" id="status" aria-label="Статус моделей">
  <header><h2 class="kicker">Статус моделей</h2><span id="status-message" role="status">Загружаем данные…</span>
    <span id="status-location"></span>
    <button type="button" id="status-refresh" class="chip">${icon('refresh')}Обновить</button></header>
  <div id="status-list"></div>
  <div class="measure-note"><span>Медиана за 15 минут · Речь — до первого слова, ответ — до первого токена. Нужно не менее 5 замеров.</span>
  <button class="chip" id="more-models" type="button" hidden>Все модели</button></div>
</section>`;

export function renderPage(policy: CommercialPolicy, file: DesktopDownload | null, section?: 'pricing' | 'download') {
  const title = section === 'pricing' ? 'Тарифы' : section === 'download' ? 'Скачать для Linux' : 'AI-ассистент для интервью и созвонов';
  return documentPage(title, `<section class="hero" id="overview">
  <div class="intro">
    <div class="pill"><i class="dot"></i>Linux x64 · 2 канала речи · ${policy.mode === 'beta' ? 'Закрытая бета' : 'Live AI'}</div>
    <h1>AI-ассистент для интервью <br>и рабочих созвонов</h1>
    <p>GhostTalk различает ваш голос и голос собеседника, подсказывает ответы по вашим материалам и помогает разобрать встречу.</p>
    <div class="actions">
      <a class="btn primary" ${file ? `href="${file.downloadUrl}" download` : 'href="#download"'}>${icon('download')}${file ? 'Скачать для Linux (.deb)' : 'Установка на Linux'}</a>
      <a class="btn secondary" href="/cabinet/">Открыть кабинет ${icon('arrow-right')}</a>
    </div>
  </div>${demo}
</section>
${features}
${downloadSection(file)}
${pricingSection(policy)}
${statusBar}`, policy, section);
}

const legalLabels = { privacy: 'Конфиденциальность', terms: 'Условия использования', refunds: 'Возвраты' };
export function legalPage(page: keyof typeof legalLabels, policy: CommercialPolicy) {
  const title = legalLabels[page];
  const beta = {
    privacy: 'Для входа используем электронную почту и cookie сессии. Подтверждение уведомления о cookie хранится в вашем браузере. В кабинете сохраняются контексты, загруженные материалы, история встреч и разборы. Для подсказок звук, текст, фрагменты документов или выбранные снимки могут передаваться сервисам распознавания и моделям. Включайте запись только с разрешения участников. Управление своими данными доступно в кабинете.',
    terms: 'Доступ к бета-версии предоставляется по приглашению. Используйте подсказки и передавайте данные только в тех случаях, когда это разрешено участниками и правилами встречи. Проверяйте ответы моделей самостоятельно.',
    refunds: 'Продажи не открыты. В бета-версии плату за доступ не взимаем.',
  };
  return documentPage(title, `<article class="legal wide"><div class="kicker">GhostTalk · ${policy.mode === 'beta' ? 'Закрытая бета' : 'Версия ' + escape(policy.policyVersion)}</div>
    <h1>${title}</h1>
    ${policy.legal.operator ? `<strong>${escape(policy.legal.operator)}</strong>` : ''}
    <p>${escape(policy.mode === 'commercial' ? policy.legal[page] : beta[page])}</p>
    <a class="btn secondary" href="/cabinet/#privacy">Управление данными ${icon('arrow-right')}</a>
  </article>`, policy);
}
