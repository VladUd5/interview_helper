export function renderPage(opts: { title: string; initialSection?: 'pricing' | 'download' }): string {
  const sectionAttr = opts.initialSection ? ` data-initial-section="${opts.initialSection}"` : '';
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="GhostTalk — невидимый AI-ассистент для интервью и созвонов: скрытое окно, 2-канальная речь, гибридный RAG и Evidence Review v2.">
<title>${opts.title}</title>
<link rel="stylesheet" href="/site/style.css">
<script src="/site/app.js" defer></script>
</head>
<body${sectionAttr}>
<header class="site-header">
  <div class="container header-inner">
    <a href="/" class="brand" aria-label="GhostTalk — на главную">
      <img src="/assets/ghosttalk-avatar.jpg" alt="GhostTalk" class="nav-avatar" width="36" height="36">
      <span class="brand-name">GhostTalk</span>
    </a>
    <nav class="site-nav" aria-label="Основная навигация">
      <a href="/#overview" class="nav-link">Обзор</a>
      <a href="/#features" class="nav-link">Возможности</a>
      <a href="/download" class="nav-link nav-link-download">Скачать</a>
      <a href="/pricing" class="nav-link">Pricing</a>
      <a href="/#status" class="nav-link">Статус</a>
    </nav>
    <div class="header-actions">
      <a href="/cabinet/" class="btn btn-primary btn-sm">Войти в кабинет</a>
    </div>
  </div>
</header>

<aside id="download-popup" class="download-popup" role="dialog" aria-label="Скачать GhostTalk для Linux">
  <div class="download-popup-head">
    <span class="download-popup-pill">Свежая сборка · v0.1.15</span>
    <button id="download-popup-close" type="button" class="download-popup-close" aria-label="Закрыть окно">×</button>
  </div>
  <p class="download-popup-title">Скачайте GhostTalk Desktop</p>
  <p class="download-popup-text">Невидимое окно, 10-дневная сессия, новый интерфейс и гайд при первом входе.</p>
  <div class="download-popup-actions">
    <a href="/downloads/GhostTalk_0.1.15_amd64.deb" download class="btn btn-download-primary btn-sm">Скачать .deb (47 МБ)</a>
    <a href="/download" class="download-popup-more">Подробнее</a>
  </div>
</aside>

<main>
  <section id="overview" class="hero">
    <div class="container hero-grid">
      <div class="hero-copy">
        <div class="hero-kicker">
          <span class="kicker-dot" aria-hidden="true"></span>
          <span>Скрытый оверлей · 2 канала речи · Live AI</span>
        </div>
        <h1>Невидимый AI-ассистент для интервью и созвонов</h1>
        <p class="hero-lead">
          Подсказки в реальном времени поверх Zoom, Google Meet и Teams. Окно защищено от захвата экрана, раздельно слышит собеседника и вас, и опирается на ваши документы.
        </p>
        <div class="hero-cta">
          <a href="/cabinet/" class="btn btn-primary btn-lg">Открыть кабинет</a>
          <a href="#pricing" class="btn btn-secondary btn-lg">Посмотреть тарифы</a>
        </div>
        <dl class="hero-highlights">
          <div>
            <dt>Защита экрана</dt>
            <dd>display-affinity</dd>
          </div>
          <div>
            <dt>Ответы в эфире</dt>
            <dd>Пословный стрим</dd>
          </div>
          <div>
            <dt>Контекст</dt>
            <dd>Гибридный RAG</dd>
          </div>
        </dl>
      </div>

      <div class="hero-mascot">
        <div class="obsidian-frame">
          <div class="frame-bar" aria-hidden="true">
            <span class="frame-dot"></span>
            <span class="frame-dot"></span>
            <span class="frame-dot"></span>
            <span class="frame-title">ghosttalk.overlay</span>
            <span class="frame-badge">STEALTH ON</span>
          </div>
          <div class="mascot-stage">
            <img src="/assets/ghosttalk-avatar.jpg" alt="16-битный призрак GhostTalk" class="hero-avatar" width="224" height="224">
          </div>
          <div class="pixel-bubble" role="note" aria-label="Реплика маскота">
            <span class="pixel-star" aria-hidden="true">*</span>
            <p class="pixel-text">Привет. На демонстрации экрана меня не видно, а подсказка к вопросу уже готова.<span class="pixel-cursor" aria-hidden="true"></span></p>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section id="features" class="section">
    <div class="container">
      <div class="section-head">
        <p class="section-eyebrow">Возможности</p>
        <h2>Инструменты, которые работают тихо и точно</h2>
        <p class="section-sub">От невидимого оверлея во время созвона до доказательного разбора интервью и аккуратных откликов.</p>
      </div>
      <div class="features-grid">
        <article class="feature-card feature-card-wide">
          <span class="feature-tag">Stealth</span>
          <h3>Невидимое окно (display-affinity)</h3>
          <p>Системный режим исключения из захвата экрана скрывает оверлей от демонстрации и записи в Zoom, Meet, Teams и Discord — вы видите подсказки, собеседники видят только ваш рабочий стол.</p>
        </article>
        <article class="feature-card">
          <span class="feature-tag">Live Audio</span>
          <h3>2-канальная речь и пословные ответы</h3>
          <p>Раздельный захват микрофона и системного звука позволяет точно отличать вопросы интервьюера от ваших реплик и стримить ответ слово за словом без лишней задержки.</p>
        </article>
        <article class="feature-card">
          <span class="feature-tag">Knowledge</span>
          <h3>Гибридный RAG по документам</h3>
          <p>Загружайте резюме, заметки о проектах, PDF и Markdown. Гибридный точный и смысловой поиск подтягивает релевантные факты из вашего опыта прямо во время ответа.</p>
        </article>
        <article class="feature-card">
          <span class="feature-tag">Post-Interview</span>
          <h3>Evidence Review v2</h3>
          <p>Структурированный разбор прошедшего интервью с опорой на конкретные фрагменты транскрипта: сильные аргументы, пробелы в ответах и практические рекомендации.</p>
        </article>
        <article class="feature-card">
          <span class="feature-tag">Job Search</span>
          <h3>Безопасный помощник для HH.ru</h3>
          <p>Локальное расширение браузера помогает подготовить подборку вакансий и сопроводительное письмо без передачи cookies и паролей на сервер — каждый отклик вы отправляете сами.</p>
        </article>
      </div>
    </div>
  </section>

  <section id="download" class="section download-section">
    <div class="container">
      <div class="download-card">
        <div class="download-card-main">
          <span class="download-badge">Desktop · Свежая версия 0.1.15</span>
          <h2>Скачать приложение GhostTalk</h2>
          <p class="download-sub">Установите нативный клиент для Linux — с системным скрытием окна от демонстрации экрана, пословным стримингом ответов и 10-дневной сессией.</p>
          <div class="download-actions">
            <a href="/downloads/GhostTalk_0.1.15_amd64.deb" download class="btn btn-download-primary">Скачать установщик (.deb · Linux x64)</a>
            <span class="download-meta">GhostTalk_0.1.15_amd64.deb · 47.4 МБ</span>
          </div>
        </div>
        <div class="download-card-side">
          <p class="download-install-label">Быстрая установка в терминале:</p>
          <pre class="download-cmd"><code>sudo apt install ./GhostTalk_0.1.15_amd64.deb</code></pre>
          <p class="download-platforms">Linux (Ubuntu / Debian x64) — доступно сейчас. Сборки для macOS и Windows — в разработке.</p>
        </div>
      </div>
    </div>
  </section>

  <section id="pricing" class="section section-alt">
    <div class="container">
      <div class="section-head">
        <p class="section-eyebrow">Pricing</p>
        <h2>Прозрачные тарифы под ваш ритм интервью</h2>
        <p class="section-sub">Начните с базового плана и переключитесь на расширенный в любой момент в личном кабинете.</p>
      </div>
      <div class="pricing-grid">
        <article class="price-card">
          <div class="price-head">
            <h3>Старт</h3>
            <p class="price-desc">Для подготовки и первых технических и HR-созвонов.</p>
            <div class="price-value">
              <span class="price-amount">990 ₽</span>
              <span class="price-period">/ месяц</span>
            </div>
          </div>
          <ul class="price-list">
            <li>Быстрые текстовые модели и потоковое распознавание речи</li>
            <li>Невидимый режим окна (display-affinity)</li>
            <li>До 5 документов в гибридном RAG</li>
            <li>Базовый разбор встреч после созвона</li>
            <li>Безопасный помощник откликов HH.ru</li>
          </ul>
          <a href="/cabinet/#billing" class="btn btn-secondary btn-block">Выбрать в кабинете</a>
        </article>

        <article class="price-card price-card-featured">
          <div class="price-badge">Популярный</div>
          <div class="price-head">
            <h3>Про</h3>
            <p class="price-desc">Для активного поиска работы и сложных системных интервью.</p>
            <div class="price-value">
              <span class="price-amount">2 490 ₽</span>
              <span class="price-period">/ месяц</span>
            </div>
          </div>
          <ul class="price-list">
            <li>Все флагманские модели для текста и анализа скриншотов</li>
            <li>Невидимый режим + 2-канальная речь с приоритетом</li>
            <li>До 50 документов в гибридном RAG (PDF, Markdown, TXT)</li>
            <li>Полный Evidence Review v2 по каждой встрече</li>
            <li>Безопасный помощник откликов HH.ru</li>
          </ul>
          <a href="/cabinet/#billing" class="btn btn-primary btn-block">Выбрать в кабинете</a>
        </article>

        <article class="price-card">
          <div class="price-head">
            <h3>Команда</h3>
            <p class="price-desc">Для менторов, карьерных центров и подготовки групп.</p>
            <div class="price-value">
              <span class="price-amount">6 900 ₽</span>
              <span class="price-period">/ месяц</span>
            </div>
          </div>
          <ul class="price-list">
            <li>Все модели и повышенные лимиты на одновременные созвоны</li>
            <li>Невидимый режим (display-affinity) для всех участников</li>
            <li>Расширенная база документов RAG и шаблоны контекстов</li>
            <li>Evidence Review v2 и история разборов команды</li>
            <li>Приоритетная поддержка и онбординг</li>
          </ul>
          <a href="/cabinet/#billing" class="btn btn-secondary btn-block">Выбрать в кабинете</a>
        </article>
      </div>
    </div>
  </section>

  <section id="status" class="section">
    <div class="container">
      <div class="status-panel">
        <div class="status-header">
          <div>
            <p class="section-eyebrow">Мониторинг</p>
            <h2>Статус моделей</h2>
          </div>
          <div class="status-meta">
            <span id="status-location" class="location-pill">Сервер: Европа</span>
            <button id="status-refresh" type="button" class="btn btn-secondary btn-sm">Обновить</button>
          </div>
        </div>
        <div class="status-legend" aria-label="Обозначения статуса">
          <span class="legend-item"><span class="dot dot-green" aria-hidden="true"></span>Работает (STT &lt; 1.2 с · LLM &lt; 4.5 с)</span>
          <span class="legend-item"><span class="dot dot-yellow" aria-hidden="true"></span>Задержка (STT до 3 с · LLM до 10 с)</span>
          <span class="legend-item"><span class="dot dot-red" aria-hidden="true"></span>Не работает — переключите</span>
        </div>
        <p id="status-message" class="status-message" role="status">Загружаем статус…</p>
        <ul id="status-list" class="status-list" aria-live="polite"></ul>
      </div>
    </div>
  </section>
</main>

<footer class="site-footer">
  <div class="container footer-inner">
    <div class="footer-brand">
      <img src="/assets/ghosttalk-avatar.jpg" alt="" class="footer-avatar" width="24" height="24">
      <span>GhostTalk</span>
    </div>
    <div class="footer-links">
      <a href="/#overview">Обзор</a>
      <a href="/#features">Возможности</a>
      <a href="/download">Скачать</a>
      <a href="/pricing">Pricing</a>
      <a href="/#status">Статус</a>
      <a href="/cabinet/">Кабинет</a>
    </div>
  </div>
</footer>
<div id="cookie-banner" class="cookie-banner" role="dialog" aria-live="polite" aria-label="Уведомление об использовании cookies" hidden>
  <div class="cookie-banner-inner">
    <p class="cookie-banner-text">
      Мы используем технические файлы cookie для работы личного кабинета и сохранения вашей сессии.
      Продолжая пользоваться сайтом, вы соглашаетесь с использованием cookies.
    </p>
    <button id="cookie-banner-accept" type="button" class="btn btn-primary btn-sm">Согласен</button>
  </div>
</div>
</body>
</html>`;
}

export const landingHtml = renderPage({ title: 'GhostTalk — Невидимый AI-ассистент для интервью и созвонов' });
export const pricingHtml = renderPage({ title: 'GhostTalk — Тарифы', initialSection: 'pricing' });
export const downloadHtml = renderPage({ title: 'GhostTalk — Скачать приложение', initialSection: 'download' });
