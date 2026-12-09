import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import type { Db } from './db.js';
import { readModelLatency, readSpeechLatency } from './latency.js';

export interface SitePageOptions {
  db: Db;
}

export type PublicModelKind = 'speech' | 'text' | 'vision';
export type PublicModelGroup = 'speech' | 'llm';
export type PublicModelStatus = 'green' | 'yellow' | 'red';

export interface PublicStatusModel {
  name: string;
  kind: PublicModelKind;
  group: PublicModelGroup;
  serverLocation: string;
  status: PublicModelStatus;
  statusLabel: string;
  latencyMs: number | null;
}

export interface PublicServerGroupStatus {
  location: string;
  status: PublicModelStatus;
  statusLabel: string;
}

export interface PublicStatusResponse {
  serverLocation: string;
  servers: {
    speech: PublicServerGroupStatus;
    llm: PublicServerGroupStatus;
  };
  models: PublicStatusModel[];
}

const DEFAULT_SERVER_LOCATION = 'Европа';
const SPEECH_SERVER_LOCATION = (process.env.STT_SERVER_LOCATION ?? DEFAULT_SERVER_LOCATION).trim() || DEFAULT_SERVER_LOCATION;
const LLM_SERVER_LOCATION = (process.env.LLM_SERVER_LOCATION ?? DEFAULT_SERVER_LOCATION).trim() || DEFAULT_SERVER_LOCATION;
const SPEECH_GREEN_LATENCY_MAX_MS = 1_200;
const SPEECH_YELLOW_LATENCY_MAX_MS = 3_000;
const LLM_GREEN_LATENCY_MAX_MS = 4_500;
const LLM_YELLOW_LATENCY_MAX_MS = 10_000;
const SITE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

const avatarAsset = readFileSync(new URL('../assets/ghosttalk-avatar.jpg', import.meta.url));

const VENDOR_SUFFIX_RE = /\s*[·|—–-]\s*(?:getapi(?:-ru)?|openrouter|polza|nexara|deepgram|vosk|codex(?:-local)?)(?:\s*\([^)]*\))?$/i;
const VENDOR_INLINE_RE = /\b(?:getapi(?:-ru)?|openrouter|polza|nexara|deepgram|vosk)\b/gi;
const DELAY_SUFFIX_RE = /\s*[·|—–-]\s*\d+\s*(?:ms|мс)\b/gi;
const UNVERIFIED_NOTE_RE = /,?\s*не проверено\b/gi;

function fallbackModelName(kind: PublicModelKind): string {
  if (kind === 'speech') return 'Распознавание речи';
  if (kind === 'vision') return 'Анализ экрана';
  return 'Текстовая модель';
}

export function sanitizeModelTitle(rawTitle: string, kind: PublicModelKind): string {
  let clean = rawTitle.trim();
  // Preserve parenthetical qualifiers like "(скриншоты)" even if a vendor precedes them.
  const screenshotTag = /\(скриншоты(?:,\s*не проверено)?\)/i.test(clean);
  clean = clean.replace(DELAY_SUFFIX_RE, '');
  clean = clean.replace(VENDOR_SUFFIX_RE, '');
  clean = clean.replace(VENDOR_INLINE_RE, '');
  clean = clean.replace(UNVERIFIED_NOTE_RE, '');
  clean = clean.replace(/\(\s*,?\s*\)/g, '');
  clean = clean.replace(/\s*[·|—–-]\s*$/g, '');
  clean = clean.replace(/^\s*[·|—–-]\s*/g, '');
  clean = clean.replace(/\s{2,}/g, ' ').trim();

  if (screenshotTag && !/скриншоты/i.test(clean)) {
    clean = clean ? `${clean} (скриншоты)` : 'Анализ экрана';
  }

  if (kind === 'speech') {
    if (!clean) return fallbackModelName(kind);
    if (/^(?:realtime|nova\s*3|small\s*ru)$/i.test(clean)) {
      return `Распознавание речи (${clean})`;
    }
  }

  return clean || fallbackModelName(kind);
}

function computeModelStatus(
  kind: PublicModelKind,
  enabled: boolean,
  latencyMs: number | null,
  unavailable: boolean,
): { status: PublicModelStatus; statusLabel: string } {
  if (!enabled || unavailable) {
    return { status: 'red', statusLabel: 'Не работает — переключите' };
  }
  const greenMax = kind === 'speech' ? SPEECH_GREEN_LATENCY_MAX_MS : LLM_GREEN_LATENCY_MAX_MS;
  const yellowMax = kind === 'speech' ? SPEECH_YELLOW_LATENCY_MAX_MS : LLM_YELLOW_LATENCY_MAX_MS;
  if (latencyMs === null || latencyMs < greenMax) {
    return { status: 'green', statusLabel: 'Работает' };
  }
  if (latencyMs <= yellowMax) {
    return { status: 'yellow', statusLabel: 'Задержка' };
  }
  return { status: 'red', statusLabel: 'Не работает — переключите' };
}

function summarizeGroupStatus(models: PublicStatusModel[]): { status: PublicModelStatus; statusLabel: string } {
  if (models.length === 0) return { status: 'red', statusLabel: 'Не работает — переключите' };
  if (models.some((m) => m.status === 'green')) return { status: 'green', statusLabel: 'Работает' };
  if (models.some((m) => m.status === 'yellow')) return { status: 'yellow', statusLabel: 'Задержка' };
  return { status: 'red', statusLabel: 'Не работает — переключите' };
}

function renderPage(opts: { title: string; initialSection?: 'pricing' | 'download' }): string {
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
</body>
</html>`;
}

const landingHtml = renderPage({ title: 'GhostTalk — Невидимый AI-ассистент для интервью и созвонов' });
const pricingHtml = renderPage({ title: 'GhostTalk — Тарифы', initialSection: 'pricing' });
const downloadHtml = renderPage({ title: 'GhostTalk — Скачать приложение', initialSection: 'download' });

const styleCss = `@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/cabinet/fonts/inter-cyrillic-wght-normal.woff2') format('woff2');
  unicode-range: U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116;
}
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/cabinet/fonts/inter-latin-wght-normal.woff2') format('woff2');
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
}

:root {
  color-scheme: dark;
  --bg: #080c14;
  --bg-elevated: #0f1624;
  --surface: #131c2e;
  --surface-hover: #18233a;
  --obsidian: #070a11;
  --border: rgba(148, 163, 184, 0.16);
  --border-strong: rgba(148, 163, 184, 0.3);
  --text: #f1f5f9;
  --text-soft: #94a3b8;
  --text-muted: #64748b;
  --accent: #38bdf8;
  --accent-strong: #0ea5e9;
  --accent-indigo: #818cf8;
  --accent-glow: rgba(56, 189, 248, 0.18);
  --green: #22c55e;
  --green-bg: rgba(34, 197, 94, 0.14);
  --green-border: rgba(34, 197, 94, 0.36);
  --yellow: #eab308;
  --yellow-bg: rgba(234, 179, 8, 0.14);
  --yellow-border: rgba(234, 179, 8, 0.36);
  --red: #ef4444;
  --red-bg: rgba(239, 68, 68, 0.14);
  --red-border: rgba(239, 68, 68, 0.38);
  --radius-sm: 8px;
  --radius-md: 14px;
  --radius-lg: 20px;
  --mono: ui-monospace, 'Cascadia Mono', 'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }

body {
  margin: 0;
  min-height: 100vh;
  font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  color: var(--text);
  background:
    radial-gradient(60rem 36rem at 15% -10%, rgba(56, 189, 248, 0.12), transparent 60%),
    radial-gradient(50rem 32rem at 88% 8%, rgba(129, 140, 248, 0.12), transparent 58%),
    var(--bg);
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}

a { color: inherit; text-decoration: none; }

.container {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 1.25rem;
}

/* Header */
.site-header {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(8, 12, 20, 0.84);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
}

.header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  min-height: 4.25rem;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 0.7rem;
  font-weight: 700;
  font-size: 1.08rem;
  letter-spacing: -0.02em;
}

.nav-avatar,
.hero-avatar,
.footer-avatar {
  image-rendering: pixelated;
  image-rendering: crisp-edges;
  display: block;
}

.nav-avatar {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--obsidian);
  object-fit: cover;
}

.brand-name {
  color: var(--text);
}

.site-nav {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.nav-link {
  padding: 0.45rem 0.85rem;
  border-radius: var(--radius-sm);
  color: var(--text-soft);
  font-size: 0.94rem;
  font-weight: 500;
  transition: color 0.15s ease, background 0.15s ease;
}

.nav-link:hover,
.nav-link:focus-visible {
  color: var(--text);
  background: rgba(148, 163, 184, 0.1);
}

.header-actions {
  display: flex;
  align-items: center;
}

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  border-radius: 10px;
  font-family: inherit;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}

.btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.btn-sm {
  padding: 0.5rem 0.95rem;
  font-size: 0.88rem;
}

.btn-lg {
  padding: 0.8rem 1.4rem;
  font-size: 0.98rem;
}

.btn-block {
  width: 100%;
  padding: 0.78rem 1.15rem;
  font-size: 0.95rem;
}

.btn-primary {
  background: linear-gradient(135deg, var(--accent), var(--accent-indigo));
  color: #06101d;
  box-shadow: 0 8px 24px -8px rgba(56, 189, 248, 0.55);
}

.btn-primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 12px 28px -8px rgba(56, 189, 248, 0.7);
}

.btn-secondary {
  background: rgba(148, 163, 184, 0.08);
  color: var(--text);
  border-color: var(--border-strong);
}

.btn-secondary:hover {
  background: rgba(148, 163, 184, 0.15);
  border-color: rgba(148, 163, 184, 0.45);
}

.btn:disabled {
  opacity: 0.6;
  cursor: default;
  transform: none;
}

/* Hero */
.hero {
  padding: 4.5rem 0 4rem;
}

.hero-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 3rem;
  align-items: center;
}

.hero-kicker {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.35rem 0.85rem;
  border-radius: 999px;
  border: 1px solid rgba(56, 189, 248, 0.3);
  background: rgba(56, 189, 248, 0.09);
  color: #bae6fd;
  font-size: 0.84rem;
  font-weight: 500;
  margin-bottom: 1.25rem;
}

.kicker-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 10px var(--accent);
}

.hero h1 {
  margin: 0 0 1.15rem;
  font-size: clamp(2.1rem, 4.2vw, 3.25rem);
  line-height: 1.12;
  letter-spacing: -0.03em;
  color: #f8fafc;
}

.hero-lead {
  margin: 0 0 1.8rem;
  font-size: 1.08rem;
  color: var(--text-soft);
  max-width: 36rem;
}

.hero-cta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.85rem;
  margin-bottom: 2.2rem;
}

.hero-highlights {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1rem;
  margin: 0;
  padding-top: 1.4rem;
  border-top: 1px solid var(--border);
}

.hero-highlights dt {
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  margin-bottom: 0.25rem;
}

.hero-highlights dd {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 600;
  color: var(--text);
}

/* Obsidian Mascot Frame */
.obsidian-frame {
  background: linear-gradient(180deg, #0c1220 0%, var(--obsidian) 100%);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: var(--radius-lg);
  padding: 1rem;
  box-shadow:
    0 24px 60px -20px rgba(0, 0, 0, 0.85),
    0 0 0 1px rgba(56, 189, 248, 0.08) inset;
}

.frame-bar {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.25rem 0.35rem 0.85rem;
  border-bottom: 1px solid var(--border);
  margin-bottom: 1rem;
}

.frame-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: rgba(148, 163, 184, 0.28);
}

.frame-title {
  margin-left: 0.4rem;
  font-family: var(--mono);
  font-size: 0.78rem;
  color: var(--text-muted);
}

.frame-badge {
  margin-left: auto;
  font-family: var(--mono);
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: #86efac;
  background: rgba(34, 197, 94, 0.14);
  border: 1px solid rgba(34, 197, 94, 0.35);
  border-radius: 6px;
  padding: 0.15rem 0.48rem;
}

.mascot-stage {
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 1.35rem;
  border-radius: 12px;
  background:
    radial-gradient(circle at 50% 45%, rgba(56, 189, 248, 0.16), transparent 64%),
    linear-gradient(rgba(148, 163, 184, 0.05) 1px, transparent 1px),
    linear-gradient(90deg, rgba(148, 163, 184, 0.05) 1px, transparent 1px),
    #060910;
  background-size: 100% 100%, 16px 16px, 16px 16px, 100% 100%;
  border: 1px solid rgba(148, 163, 184, 0.14);
}

.hero-avatar {
  width: 224px;
  height: 224px;
  border-radius: 10px;
  object-fit: cover;
  border: 2px solid rgba(226, 232, 240, 0.18);
  box-shadow: 0 16px 36px -12px rgba(0, 0, 0, 0.9);
  animation: ghost-float 3.6s ease-in-out infinite;
  will-change: transform;
}

@keyframes ghost-float {
  0%, 100% { transform: translateY(0px); }
  50% { transform: translateY(-9px); }
}

@media (prefers-reduced-motion: reduce) {
  .hero-avatar,
  .download-popup {
    animation: none !important;
  }
}

.download-popup {
  position: fixed;
  top: 78px;
  right: 20px;
  z-index: 60;
  width: min(332px, calc(100vw - 28px));
  padding: 1rem 1.05rem;
  border-radius: 16px;
  background: #ffffff;
  color: #0f172a;
  border: 2px solid #2563eb;
  box-shadow: 0 22px 48px -12px rgba(15, 23, 42, 0.65), 0 0 0 4px rgba(37, 99, 235, 0.18);
  animation: popup-in 0.35s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.download-popup[hidden] {
  display: none;
}

@keyframes popup-in {
  from { opacity: 0; transform: translateY(-10px) scale(0.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.download-popup-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.45rem;
}

.download-popup-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 0.75rem;
  font-weight: 700;
}

.download-popup-close {
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 8px;
  background: #f1f5f9;
  color: #334155;
  font-size: 1.1rem;
  line-height: 1;
  cursor: pointer;
}

.download-popup-close:hover {
  background: #e2e8f0;
  color: #0f172a;
}

.download-popup-title {
  margin: 0 0 0.25rem;
  font-size: 1rem;
  font-weight: 700;
  color: #0f172a;
}

.download-popup-text {
  margin: 0 0 0.8rem;
  font-size: 0.85rem;
  line-height: 1.45;
  color: #475569;
}

.download-popup-actions {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
}

.download-popup-more {
  font-size: 0.84rem;
  font-weight: 600;
  color: #1d4ed8;
  text-decoration: none;
}

.download-popup-more:hover {
  text-decoration: underline;
}

.download-section {
  background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 52%, #0284c7 100%);
  border-top: 1px solid rgba(255, 255, 255, 0.18);
  border-bottom: 1px solid rgba(255, 255, 255, 0.18);
}

.download-card {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: 1.75rem;
  align-items: center;
  padding: 2rem 2.2rem;
  border-radius: 20px;
  background: #ffffff;
  color: #0f172a;
  box-shadow: 0 28px 60px -20px rgba(15, 23, 42, 0.55);
}

.download-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.25rem 0.75rem;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 0.78rem;
  font-weight: 700;
  margin-bottom: 0.85rem;
}

.download-card h2 {
  margin: 0 0 0.65rem;
  color: #0f172a;
  font-size: clamp(1.45rem, 2.5vw, 1.95rem);
}

.download-sub {
  margin: 0 0 1.25rem;
  color: #334155;
  line-height: 1.6;
}

.download-actions {
  display: flex;
  align-items: center;
  gap: 1rem;
  flex-wrap: wrap;
}

.btn-download-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #1d4ed8;
  color: #ffffff;
  border: 1px solid #1e40af;
  font-weight: 600;
}

.btn-download-primary:hover {
  background: #1e40af;
  color: #ffffff;
}

.download-meta {
  font-size: 0.84rem;
  font-weight: 600;
  color: #475569;
}

.download-card-side {
  padding: 1.25rem 1.35rem;
  border-radius: 14px;
  background: #f1f5f9;
  border: 1px solid #cbd5e1;
}

.download-install-label {
  margin: 0 0 0.5rem;
  font-size: 0.84rem;
  font-weight: 700;
  color: #1e293b;
}

.download-cmd {
  margin: 0 0 0.75rem;
  padding: 0.75rem 0.9rem;
  border-radius: 10px;
  background: #0f172a;
  color: #e2e8f0;
  font-size: 0.82rem;
  overflow-x: auto;
}

.download-platforms {
  margin: 0;
  font-size: 0.82rem;
  line-height: 1.5;
  color: #475569;
}

@media (max-width: 820px) {
  .download-card {
    grid-template-columns: 1fr;
    padding: 1.45rem;
  }
}

/* Undertale-inspired pixel speech bubble */
.pixel-bubble {
  margin-top: 1rem;
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  padding: 0.9rem 1rem;
  background: #05070c;
  border: 2px solid #e2e8f0;
  box-shadow: 0 0 0 2px #05070c, 0 0 0 4px rgba(148, 163, 184, 0.3);
  border-radius: 2px;
  font-family: var(--mono);
  font-size: 0.88rem;
  line-height: 1.5;
  color: #f8fafc;
}

.pixel-star {
  color: var(--accent);
  font-weight: 700;
  flex-shrink: 0;
}

.pixel-text {
  margin: 0;
}

.pixel-cursor {
  display: inline-block;
  width: 8px;
  height: 1em;
  margin-left: 4px;
  vertical-align: -2px;
  background: #f8fafc;
  animation: blink 1.1s steps(2, start) infinite;
}

@keyframes blink {
  to { visibility: hidden; }
}

/* Sections */
.section {
  padding: 4.25rem 0;
}

.section-alt {
  background: rgba(15, 22, 36, 0.65);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}

.section-head {
  max-width: 40rem;
  margin-bottom: 2.4rem;
}

.section-eyebrow {
  margin: 0 0 0.45rem;
  font-size: 0.82rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--accent);
}

.section-head h2,
.status-header h2 {
  margin: 0 0 0.65rem;
  font-size: clamp(1.6rem, 3vw, 2.2rem);
  line-height: 1.2;
  letter-spacing: -0.025em;
}

.section-sub {
  margin: 0;
  color: var(--text-soft);
  font-size: 1rem;
}

/* Features */
.features-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 1.15rem;
}

.feature-card {
  grid-column: span 2;
  padding: 1.45rem 1.5rem;
  border-radius: var(--radius-md);
  background: var(--surface);
  border: 1px solid var(--border);
  transition: border-color 0.18s ease, background 0.18s ease, transform 0.18s ease;
}

.feature-card-wide {
  grid-column: span 3;
}

.feature-card:nth-child(2) {
  grid-column: span 3;
}

.feature-card:hover {
  border-color: rgba(56, 189, 248, 0.38);
  background: var(--surface-hover);
  transform: translateY(-2px);
}

.feature-tag {
  display: inline-block;
  margin-bottom: 0.85rem;
  padding: 0.2rem 0.6rem;
  border-radius: 6px;
  font-family: var(--mono);
  font-size: 0.74rem;
  font-weight: 600;
  color: #bae6fd;
  background: rgba(56, 189, 248, 0.1);
  border: 1px solid rgba(56, 189, 248, 0.24);
}

.feature-card h3 {
  margin: 0 0 0.55rem;
  font-size: 1.12rem;
  letter-spacing: -0.015em;
}

.feature-card p {
  margin: 0;
  font-size: 0.94rem;
  color: var(--text-soft);
}

/* Pricing */
.pricing-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1.25rem;
  align-items: stretch;
}

.price-card {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 1.75rem 1.6rem;
  border-radius: var(--radius-lg);
  background: var(--surface);
  border: 1px solid var(--border);
}

.price-card-featured {
  background: linear-gradient(180deg, rgba(56, 189, 248, 0.1) 0%, var(--surface) 42%);
  border-color: rgba(56, 189, 248, 0.45);
  box-shadow: 0 20px 50px -24px rgba(56, 189, 248, 0.4);
}

.price-badge {
  position: absolute;
  top: -0.75rem;
  right: 1.4rem;
  padding: 0.2rem 0.75rem;
  border-radius: 999px;
  background: linear-gradient(135deg, var(--accent), var(--accent-indigo));
  color: #06101d;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.03em;
}

.price-head h3 {
  margin: 0 0 0.35rem;
  font-size: 1.28rem;
}

.price-desc {
  margin: 0 0 1.25rem;
  color: var(--text-soft);
  font-size: 0.92rem;
  min-height: 2.9rem;
}

.price-value {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  padding-bottom: 1.25rem;
  margin-bottom: 1.25rem;
  border-bottom: 1px solid var(--border);
}

.price-amount {
  font-size: 2rem;
  font-weight: 800;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
}

.price-period {
  color: var(--text-muted);
  font-size: 0.9rem;
}

.price-list {
  list-style: none;
  margin: 0 0 1.65rem;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  flex: 1;
}

.price-list li {
  position: relative;
  padding-left: 1.35rem;
  font-size: 0.93rem;
  color: #cbd5e1;
}

.price-list li::before {
  content: '✓';
  position: absolute;
  left: 0;
  color: var(--accent);
  font-weight: 700;
}

/* Status */
.status-panel {
  padding: 1.85rem 2rem;
  border-radius: var(--radius-lg);
  background: var(--surface);
  border: 1px solid var(--border);
}

.status-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1.15rem;
}

.status-meta {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.location-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.42rem 0.85rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.1);
  border: 1px solid var(--border-strong);
  font-size: 0.88rem;
  font-weight: 600;
  color: var(--text);
}

.status-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  padding-bottom: 1.15rem;
  margin-bottom: 1.15rem;
  border-bottom: 1px solid var(--border);
  font-size: 0.84rem;
  color: var(--text-soft);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
}

.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
}

.dot-green { background: var(--green); box-shadow: 0 0 8px rgba(34, 197, 94, 0.6); }
.dot-yellow { background: var(--yellow); box-shadow: 0 0 8px rgba(234, 179, 8, 0.6); }
.dot-red { background: var(--red); box-shadow: 0 0 8px rgba(239, 68, 68, 0.6); }

.status-message {
  margin: 0;
  color: var(--text-soft);
  font-size: 0.94rem;
}

.status-message[hidden] {
  display: none;
}

.status-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.65rem;
}

.status-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-top: 0.55rem;
  padding: 0.35rem 0.2rem 0.15rem;
  font-size: 0.82rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-muted);
}

.status-group-head:first-child {
  margin-top: 0;
}

.status-group-server {
  font-size: 0.78rem;
  font-weight: 600;
  text-transform: none;
  letter-spacing: 0;
  color: var(--text);
  padding: 0.16rem 0.6rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: rgba(15, 23, 42, 0.72);
}

.status-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 1rem;
  padding: 0.9rem 1.1rem;
  border-radius: var(--radius-md);
  background: rgba(8, 12, 20, 0.55);
  border: 1px solid var(--border);
}

.status-model-main {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  min-width: 0;
}

.status-model-name {
  font-weight: 600;
  font-size: 0.98rem;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-kind {
  flex-shrink: 0;
  padding: 0.14rem 0.5rem;
  border-radius: 6px;
  font-size: 0.74rem;
  font-weight: 600;
  color: var(--text-soft);
  background: rgba(148, 163, 184, 0.12);
  border: 1px solid var(--border);
}

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.28rem 0.72rem;
  border-radius: 999px;
  font-size: 0.84rem;
  font-weight: 600;
  white-space: nowrap;
}

.status-badge-green {
  color: #bbf7d0;
  background: var(--green-bg);
  border: 1px solid var(--green-border);
}

.status-badge-yellow {
  color: #fef08a;
  background: var(--yellow-bg);
  border: 1px solid var(--yellow-border);
}

.status-badge-red {
  color: #fecaca;
  background: var(--red-bg);
  border: 1px solid var(--red-border);
}

.status-latency {
  font-family: var(--mono);
  font-size: 0.9rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-soft);
  min-width: 4.8rem;
  text-align: right;
}

/* Footer */
.site-footer {
  border-top: 1px solid var(--border);
  padding: 1.8rem 0;
  color: var(--text-muted);
  font-size: 0.88rem;
}

.footer-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.footer-brand {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  font-weight: 600;
  color: var(--text-soft);
}

.footer-avatar {
  width: 24px;
  height: 24px;
  border-radius: 5px;
  border: 1px solid var(--border);
}

.footer-links {
  display: flex;
  flex-wrap: wrap;
  gap: 1.15rem;
}

.footer-links a:hover {
  color: var(--text);
}

@media (max-width: 960px) {
  .hero-grid {
    grid-template-columns: 1fr;
    gap: 2.25rem;
  }
  .features-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .feature-card,
  .feature-card-wide,
  .feature-card:nth-child(2) {
    grid-column: span 1;
  }
  .pricing-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 680px) {
  .site-nav {
    display: none;
  }
  .hero {
    padding: 3rem 0 2.75rem;
  }
  .hero-highlights {
    grid-template-columns: 1fr;
    gap: 0.75rem;
  }
  .features-grid {
    grid-template-columns: 1fr;
  }
  .status-panel {
    padding: 1.35rem 1.15rem;
  }
  .status-row {
    grid-template-columns: 1fr auto;
    gap: 0.6rem;
  }
  .status-badge {
    grid-column: 1 / 2;
    justify-self: start;
  }
  .status-latency {
    grid-column: 2 / 3;
    grid-row: 1 / 3;
  }
}

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
`;

const appJs = `(() => {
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

  void loadStatus();
})();
`;

export const sitePage: FastifyPluginAsync<SitePageOptions> = async (app, { db }) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'same-origin');
  });

  app.get('/', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8')
      .send(landingHtml),
  );

  app.get('/pricing', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8')
      .send(pricingHtml),
  );

  app.get('/download', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8')
      .send(downloadHtml),
  );

  app.get('/site/style.css', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .type('text/css; charset=utf-8')
      .send(styleCss),
  );

  app.get('/site/app.js', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .type('text/javascript; charset=utf-8')
      .send(appJs),
  );

  app.get('/assets/ghosttalk-avatar.jpg', async (_req, reply) =>
    reply
      .header('Cache-Control', 'public, max-age=86400')
      .type('image/jpeg')
      .send(avatarAsset),
  );

  app.get('/api/public/status', async (_req, reply) => {
    type ModelRow = {
      key: string;
      kind: PublicModelKind;
      title: string;
      enabled: boolean;
      median_first_token_ms: number | null;
    };

    const [{ rows }, modelLatency, speechLatency] = await Promise.all([
      db.query<ModelRow>(
        `select key, kind, title, enabled, median_first_token_ms
         from catalog_models
         where enabled = true and kind in ('speech', 'text', 'vision')
         order by case kind when 'speech' then 1 when 'text' then 2 when 'vision' then 3 else 4 end, key`,
      ),
      readModelLatency(db),
      readSpeechLatency(db),
    ]);

    const models: PublicStatusModel[] = rows.map((row) => {
      let latencyMs: number | null = null;
      let unavailable = false;

      if (row.kind === 'speech') {
        const firstWord = speechLatency.firstWord;
        if (firstWord && !firstWord.stale) {
          latencyMs = firstWord.p50Ms ?? firstWord.lastMs;
        } else if (row.median_first_token_ms !== null) {
          latencyMs = row.median_first_token_ms;
        }
      } else {
        const entry = modelLatency[row.key];
        const live = entry?.ttft;
        const rtt = entry?.apiRtt;
        if (live && !live.stale) {
          unavailable = live.status === 'unavailable';
          latencyMs = live.p50Ms ?? live.lastMs;
        } else if (row.median_first_token_ms !== null) {
          latencyMs = row.median_first_token_ms;
        } else if (rtt && !rtt.stale) {
          unavailable = rtt.status === 'unavailable';
          latencyMs = rtt.p50Ms ?? rtt.lastMs;
        }
      }

      const group: PublicModelGroup = row.kind === 'speech' ? 'speech' : 'llm';
      const serverLocation = group === 'speech' ? SPEECH_SERVER_LOCATION : LLM_SERVER_LOCATION;
      const { status, statusLabel } = computeModelStatus(row.kind, row.enabled, latencyMs, unavailable);
      return {
        name: sanitizeModelTitle(row.title, row.kind),
        kind: row.kind,
        group,
        serverLocation,
        status,
        statusLabel,
        latencyMs,
      };
    });

    const speechSummary = summarizeGroupStatus(models.filter((m) => m.group === 'speech'));
    const llmSummary = summarizeGroupStatus(models.filter((m) => m.group === 'llm'));

    const payload: PublicStatusResponse = {
      serverLocation: SPEECH_SERVER_LOCATION === LLM_SERVER_LOCATION
        ? SPEECH_SERVER_LOCATION
        : `STT: ${SPEECH_SERVER_LOCATION} · LLM: ${LLM_SERVER_LOCATION}`,
      servers: {
        speech: { location: SPEECH_SERVER_LOCATION, ...speechSummary },
        llm: { location: LLM_SERVER_LOCATION, ...llmSummary },
      },
      models,
    };

    return reply
      .header('Cache-Control', 'no-store')
      .type('application/json; charset=utf-8')
      .send(payload);
  });
};
