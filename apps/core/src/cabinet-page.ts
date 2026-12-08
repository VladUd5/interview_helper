import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import { browserScript } from './cabinet-browser.js';

const cabinetFonts = new Map<string, Buffer>([
  ['inter-cyrillic-wght-normal.woff2', readFileSync(new URL('../assets/fonts/inter-cyrillic-wght-normal.woff2', import.meta.url))],
  ['inter-latin-wght-normal.woff2', readFileSync(new URL('../assets/fonts/inter-latin-wght-normal.woff2', import.meta.url))],
]);

const page = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Кабинет встреч</title>
<link rel="stylesheet" href="/cabinet/style.css">
<script src="/cabinet/app.js" defer></script>
</head>
<body>
<header>
  <a href="/cabinet/" class="brand"><span class="brand-mark" aria-hidden="true">Р</span><span>Реплика <span class="brand-sep">·</span> Кабинет встреч</span></a>
  <button id="logout" type="button" class="header-action" hidden>Выйти</button>
</header>
<main>
  <p id="notice" role="status">Проверяем вход…</p>
  <button id="retry" type="button" hidden>Повторить</button>
  <section id="login" hidden>
    <h1>Вход в кабинет</h1>
    <form id="email-form">
      <label for="email">Электронная почта</label>
      <input id="email" type="email" autocomplete="email" maxlength="320" required>
      <button>Получить код</button>
    </form>
    <form id="code-form" hidden>
      <p id="destination"></p>
      <label for="code">Код из письма</label>
      <input id="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required>
      <button>Войти</button>
      <button id="change-email" type="button" class="secondary">Изменить почту</button>
    </form>
  </section>
  <section id="history" hidden>
    <div class="section-head"><h1>Мои встречи</h1><span id="identity"></span></div>
    <div class="actions"><button id="open-settings" type="button" class="secondary">Настройки</button>
    <button id="open-documents" type="button" class="secondary">Документы</button>
    <button id="open-applications" type="button" class="secondary">Подготовка откликов</button></div>
    <p id="empty" hidden>У вас пока нет встреч.</p>
    <ul id="meetings"></ul>
    <button id="more" type="button" class="secondary" hidden>Загрузить ещё</button>
  </section>
  <section id="settings" hidden>
    <button id="settings-back" type="button" class="secondary">К списку встреч</button>
    <h1>Настройки</h1>
    <p>Активный контекст применяется к следующим встречам. Изменения не меняют уже начатую встречу.</p>
    <p id="context-empty" hidden>Контекстов пока нет. Создайте контекст для подготовки встречи.</p>
    <ul id="context-list"></ul>
    <form id="context-form" hidden>
      <h2 id="context-editor-title">Новый контекст</h2>
      <label for="context-name">Название</label>
      <input id="context-name" maxlength="200" required>
      <label for="context-text">Контекст встречи</label>
      <textarea id="context-text" maxlength="20000" rows="6"></textarea>
      <label for="context-terms">Термины — по одному на строку</label>
      <textarea id="context-terms" rows="3"></textarea>
      <div class="actions"><button id="context-save">Сохранить контекст</button><button id="context-cancel" type="button" class="secondary">Отмена</button></div>
    </form>
    <button id="context-create" type="button" class="secondary">Создать контекст</button>
    <div id="model-forms"></div>
    <section id="model-latency" aria-labelledby="model-latency-heading">
      <h2 id="model-latency-heading">Модели и задержки</h2>
      <button id="refresh-model-latency" type="button" class="secondary">Обновить задержки</button>
      <p id="model-latency-status" role="status">Нет замеров</p>
      <div id="model-latency-list" aria-live="polite"></div>
    </section>
  </section>
  <section id="documents" hidden>
    <button id="documents-back" type="button" class="secondary">К списку встреч</button>
    <h1>Документы</h1>
    <p>Готовые документы доступны для поиска и подготовки следующих встреч; встреча, которая уже идёт, не меняется.</p>
    <p id="documents-empty" hidden>Нет документов, готовых к поиску. Загрузите TXT, Markdown или PDF, затем дождитесь индексации.</p>
    <form id="upload-form">
      <label for="document-file">Файл TXT, Markdown или PDF — до 2 МБ</label>
      <input id="document-file" type="file" accept=".txt,.md,.markdown,.pdf" required>
      <button>Загрузить</button>
    </form>
    <ul id="document-list"></ul>
    <button id="refresh-documents" type="button" class="secondary">Обновить статусы</button>
    <form id="search-form">
      <label for="document-query">Поиск по своим документам</label>
      <input id="document-query" maxlength="2000" required>
      <button>Найти</button>
    </form>
    <ul id="search-results"></ul>
  </section>
  <section id="applications" hidden>
    <button id="applications-back" type="button" class="secondary">К списку встреч</button>
    <h1>Подготовка откликов</h1>
    <div id="application-hub">
      <div class="hh-setup">
        <h2>Помощник откликов на hh.ru</h2>
        <p>В Chrome откройте chrome://extensions, включите режим разработчика и выберите «Загрузить распакованное расширение» → папку tools/hh-browser. Откройте «Помощник откликов на HH» на панели Chrome и импортируйте скачанный файл.</p>
        <p><a id="application-hh-setup" href="https://hh.ru/" target="_blank" rel="noopener noreferrer">Войти на hh.ru в новой вкладке</a>. Входите только на самой площадке. Кабинет не принимает cookies, пароли или ключи сессии.</p>
        <p>Используйте уже созданное на hh.ru резюме. Письмо можно написать или вставить из материалов нашего сайта; помощник не публикует резюме.</p>
        <form id="hh-campaign-form" novalidate>
          <label for="hh-companies">Точные названия компаний — по одному на строку</label>
          <textarea id="hh-companies" rows="3" required aria-describedby="hh-list-help"></textarea>
          <label for="hh-vacancy-terms">Ключевые фразы вакансий — по одной на строку</label>
          <textarea id="hh-vacancy-terms" rows="3" required aria-describedby="hh-list-help"></textarea>
          <p id="hh-list-help">Оба списка обязательны — от 1 до 20 строк, до 120 символов в строке. Лишние пробелы и пустые строки убираются, повторы без учёта регистра объединяются.</p>
          <label for="hh-resume-url">Ссылка на своё резюме hh.ru</label>
          <input id="hh-resume-url" type="url" maxlength="149" pattern="https://hh[.]ru/resume/[A-Za-z0-9]{1,128}" placeholder="https://hh.ru/resume/ABC123" required>
          <label for="hh-letter">Сопроводительное письмо — необязательно, до 4000 символов</label>
          <textarea id="hh-letter" rows="4" maxlength="4000"></textarea>
          <label for="hh-limit">Число кандидатов в подборке — от 1 до 20</label>
          <input id="hh-limit" type="number" min="1" max="20" step="1" value="5" required>
          <button id="hh-preview">Проверить настройки</button>
          <dl id="hh-campaign-preview" class="application-preview" hidden></dl>
          <button id="hh-export" type="button" disabled>Скачать настройки помощника</button>
          <p id="hh-campaign-status" role="status"></p>
        </form>
        <p>Настройки сохраняются только в скачанный файл на вашем устройстве, не на сервере. Помощник откроет выбранную вакансию. Проверьте резюме и письмо и отправьте отклик сами на hh.ru.</p>
      </div>
      <button id="open-application-demo" type="button" class="secondary" aria-controls="application-demo" aria-expanded="false">Открыть демо</button>
      <div id="application-demo" hidden>
      <p class="demo-notice">Тестовая площадка — работодателю ничего не отправляется.</p>
      <h2>Новый черновик</h2>
      <form id="application-search-form">
        <label for="application-query">Поиск по тестовым вакансиям</label>
        <input id="application-query" type="search" maxlength="200">
        <button class="secondary">Найти вакансии</button>
      </form>
      <form id="application-draft-form">
        <label for="application-account">Демонстрационный аккаунт</label>
        <select id="application-account" required></select>
        <label for="application-vacancy">Вакансия</label>
        <select id="application-vacancy" required></select>
        <p id="application-no-vacancies" hidden>Вакансии не найдены.</p>
        <label for="application-resume">Резюме</label>
        <select id="application-resume" required></select>
        <label for="application-letter">Сопроводительное письмо</label>
        <textarea id="application-letter" maxlength="10000" rows="5"></textarea>
        <button id="application-save">Сохранить черновик</button>
      </form>
      <h2>Демонстрационные отклики</h2>
      <p id="application-empty" hidden>У вас пока нет откликов.</p>
      <ul id="application-list"></ul>
      <button id="application-more" type="button" class="secondary" hidden>Загрузить ещё</button>
      </div>
    </div>
    <div id="application-detail" hidden>
      <button id="application-detail-back" type="button" class="secondary">К демонстрационным откликам</button>
      <h2 id="application-title"></h2>
      <p id="application-status" role="status"></p>
      <p id="application-uncertain" hidden>Сверяем квитанцию тестовой площадки. Повторной подачи не будет, даже если квитанцию не удастся найти.</p>
      <dl class="application-preview">
        <dt>Площадка</dt><dd>Тестовая площадка</dd>
        <dt>Аккаунт</dt><dd id="application-preview-account"></dd>
        <dt>Работодатель</dt><dd id="application-preview-employer"></dd>
        <dt>Вакансия</dt><dd id="application-preview-vacancy"></dd>
        <dt>Резюме</dt><dd id="application-preview-resume"></dd>
        <dt>Версия отклика</dt><dd id="application-version"></dd>
        <dt>Письмо</dt><dd id="application-preview-letter" class="event-text"></dd>
      </dl>
      <div class="actions">
        <button id="application-edit" type="button" class="secondary" hidden>Изменить черновик</button>
        <button id="application-confirm" type="button" hidden>Подтвердить тестовый отклик</button>
        <button id="application-cancel" type="button" class="secondary" hidden>Отменить отклик</button>
        <button id="application-refresh" type="button" class="secondary">Обновить статус</button>
      </div>
      <form id="application-edit-form" hidden>
        <label for="application-edit-resume">Резюме</label>
        <select id="application-edit-resume" required></select>
        <label for="application-edit-letter">Сопроводительное письмо</label>
        <textarea id="application-edit-letter" maxlength="10000" rows="5"></textarea>
        <button>Сохранить новую версию</button>
        <button id="application-edit-close" class="secondary" type="button">Закрыть без сохранения</button>
      </form>
      <p id="application-receipt" hidden></p>
      <h3>История</h3>
      <ol id="application-events"></ol>
    </div>
  </section>
  <section id="detail" hidden>
    <button id="back" type="button" class="secondary">К списку встреч</button>
    <h1 id="meeting-title"></h1>
    <p id="meeting-date"></p><p id="meeting-state"></p>
    <div id="review"><h2>Разбор встречи</h2><p id="review-status">Разбор ещё не запрошен.</p><div class="actions"><button id="request-review" type="button" class="secondary">Запросить / повторить разбор</button><button id="refresh-review" type="button" class="secondary">Обновить статус</button></div><p id="review-coverage"></p><ul id="review-questions"></ul></div>
    <details id="demo-review" hidden><summary>Прежний тестовый разбор</summary><p id="demo-review-summary"></p><ul id="demo-review-questions"></ul></details>
    <button id="delete-meeting" type="button" class="secondary" hidden>Удалить историю встречи</button>
    <section id="review-source" hidden><h2>Источник вне текущей страницы</h2><ul id="review-source-event"></ul></section>
    <p id="no-events" hidden>В этой встрече пока нет событий.</p>
    <ol id="events"></ol>
    <button id="events-more" type="button" class="secondary" hidden>Загрузить ещё события</button>
  </section>
</main>
</body>
</html>`;

const style = `
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/cabinet/fonts/inter-cyrillic-wght-normal.woff2') format('woff2-variations'),
       url('/cabinet/fonts/inter-cyrillic-wght-normal.woff2') format('woff2');
  unicode-range: U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116;
}
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/cabinet/fonts/inter-latin-wght-normal.woff2') format('woff2-variations'),
       url('/cabinet/fonts/inter-latin-wght-normal.woff2') format('woff2');
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
}

:root {
  --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  --bg: #e8eef6;
  --bg-subtle: #f3f7fc;
  --surface: #ffffff;
  --surface-tint: #f5f8fd;
  --ink: #131d2e;
  --muted: #4b5c73;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --accent-soft: #eaf1fe;
  --accent-border: #bfd5fb;
  --line: #d6e0ec;
  --line-strong: #bccadd;
  --header-bg: linear-gradient(180deg, #161f2e 0%, #0f1622 100%);
  --shadow-card: 0 1px 2px rgb(15 23 42 / 5%), 0 10px 28px rgb(15 23 42 / 6%);
  --shadow-item: 0 1px 2px rgb(15 23 42 / 4%), 0 4px 12px rgb(15 23 42 / 4%);
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
  --ease: 150ms cubic-bezier(0.2, 0.8, 0.2, 1);

  font-family: var(--font-sans);
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
  -webkit-font-smoothing: antialiased;
  color: var(--ink);
  background: var(--bg);
}

* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  min-height: 100dvh;
  line-height: 1.5;
  background-color: var(--bg);
  background-image:
    radial-gradient(64rem 34rem at 12% -6%, rgb(37 99 235 / 11%), transparent 60%),
    radial-gradient(52rem 30rem at 92% 4%, rgb(99 102 241 / 9%), transparent 58%),
    linear-gradient(180deg, #e5ecf5 0%, #edf2f8 46%, #e7edf6 100%);
  background-attachment: fixed;
}

header {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--header-bg);
  color: #f4f7fb;
  min-height: 62px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: .65rem max(1.25rem, calc((100vw - 66rem)/2));
  border-bottom: 1px solid rgb(255 255 255 / 9%);
  box-shadow: 0 8px 24px rgb(10 17 28 / 20%);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: .65rem;
  color: inherit;
  font-weight: 650;
  font-size: .98rem;
  letter-spacing: -0.015em;
  text-decoration: none;
}
.brand-mark {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%);
  color: #ffffff;
  font-size: .88rem;
  font-weight: 700;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 35%), 0 2px 8px rgb(37 99 235 / 40%);
}
.brand-sep { color: #64748b; font-weight: 400; }
.header-action {
  background: rgb(255 255 255 / 8%);
  color: #e2e8f0;
  border: 1px solid rgb(255 255 255 / 14%);
  padding: .45rem .85rem;
  font-size: .88rem;
  font-weight: 500;
}
.header-action:hover:not(:disabled) {
  background: rgb(255 255 255 / 15%);
  border-color: rgb(255 255 255 / 26%);
  color: #ffffff;
}

main {
  max-width: 66rem;
  margin: 1.75rem auto 3rem;
  padding: 0 1.25rem;
}

section {
  background: var(--surface);
  padding: clamp(1.25rem, 3.2vw, 2.25rem);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
}
section section {
  background: var(--surface-tint);
  padding: 1.25rem;
  border-radius: var(--radius-md);
  box-shadow: none;
  margin-top: 1.5rem;
}

#login {
  max-width: 29rem;
  margin: 2.5rem auto;
  border-top: 3px solid var(--accent);
}

h1 {
  margin: 0 0 .85rem;
  font-size: clamp(1.45rem, 3.2vw, 1.95rem);
  font-weight: 700;
  letter-spacing: -0.025em;
  line-height: 1.2;
  overflow-wrap: anywhere;
}
h2 {
  margin: 1.4rem 0 .7rem;
  font-size: 1.12rem;
  font-weight: 650;
  letter-spacing: -0.015em;
}
h3 {
  margin: 1.2rem 0 .5rem;
  font-size: .98rem;
  font-weight: 600;
}
p { color: var(--ink); }

form { display: grid; gap: .65rem; }
label { font-weight: 600; font-size: .9rem; color: #1e2c42; }
button, input, textarea, select {
  font: inherit;
  border-radius: var(--radius-sm);
  padding: .6rem .9rem;
  transition: background-color var(--ease), border-color var(--ease), color var(--ease), box-shadow var(--ease);
}
input, textarea, select {
  min-width: 0;
  background: #ffffff;
  color: var(--ink);
  border: 1px solid var(--line-strong);
}
input:hover:not(:disabled), textarea:hover:not(:disabled), select:hover:not(:disabled) {
  border-color: #93a9c5;
}
input:focus-visible, textarea:focus-visible, select:focus-visible {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgb(37 99 235 / 18%);
}
textarea { resize: vertical; }
#settings form, #documents form, #applications form {
  margin-top: 1.15rem;
  padding: 1.1rem 1.2rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
}
#login form { margin-top: .5rem; padding: 0; border: 0; background: transparent; }

.actions { display: flex; flex-wrap: wrap; gap: .55rem; margin-block: .5rem 1.1rem; }
button {
  background: var(--accent);
  color: #ffffff;
  font-weight: 600;
  font-size: .92rem;
  border: 1px solid transparent;
  cursor: pointer;
}
button:hover:not(:disabled) {
  background: var(--accent-hover);
  box-shadow: 0 2px 10px rgb(37 99 235 / 24%);
}
button:disabled { opacity: .55; cursor: wait; box-shadow: none; }
.secondary {
  color: #182438;
  background: #eef3f9;
  border: 1px solid #cfdbe8;
  font-weight: 550;
}
.secondary:hover:not(:disabled) {
  background: #e2ebf6;
  border-color: #b4c6dc;
  box-shadow: none;
}
:focus-visible { outline: 2.5px solid var(--accent); outline-offset: 2px; }

#notice {
  margin: 0 0 1rem;
  padding: .75rem 1rem;
  border: 1px solid var(--accent-border);
  border-inline-start: 4px solid var(--accent);
  border-radius: var(--radius-md);
  background: var(--accent-soft);
  color: #163058;
  font-size: .93rem;
  font-weight: 500;
}
#notice:empty { display: none; }
#retry, #back, #settings-back, #documents-back, #applications-back, #application-detail-back {
  margin-bottom: 1rem;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  padding-bottom: 1rem;
  margin-bottom: 1rem;
  border-bottom: 1px solid var(--line);
}
.section-head h1 { margin: 0; }
#identity {
  display: inline-flex;
  align-items: center;
  gap: .45rem;
  padding: .35rem .75rem;
  border: 1px solid var(--accent-border);
  border-radius: 999px;
  background: var(--accent-soft);
  color: #1e3a6e;
  font-size: .85rem;
  font-weight: 600;
  overflow-wrap: anywhere;
}
#identity:empty { display: none; }
#identity::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}

#history > .actions {
  padding: .65rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
}
#history > .actions .secondary {
  background: var(--surface);
  border-color: var(--line);
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
}
#history > .actions .secondary:hover:not(:disabled) {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-hover);
}

ul, ol { list-style: none; padding: 0; margin: .85rem 0; display: grid; gap: .6rem; }
li {
  padding: .9rem 1rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow-item);
  overflow-wrap: anywhere;
  transition: border-color var(--ease), box-shadow var(--ease), background-color var(--ease);
}
#meetings li {
  padding: 0;
  border-inline-start: 3px solid var(--accent);
  overflow: hidden;
}
#meetings li:hover {
  border-color: var(--accent-border);
  border-inline-start-color: var(--accent-hover);
  box-shadow: 0 4px 14px rgb(37 99 235 / 10%);
}
li button {
  width: 100%;
  text-align: left;
  background: transparent;
  color: var(--ink);
  border: 0;
  border-radius: 0;
  padding: .95rem 1.1rem;
  font-weight: 550;
}
li button:hover:not(:disabled) {
  background: var(--surface-tint);
  color: var(--accent-hover);
  box-shadow: none;
}
#context-list li, #document-list li, #search-results li, #events li {
  background: var(--surface-tint);
  box-shadow: none;
}
#context-list li button, #document-list li button {
  width: auto;
  border: 1px solid #cfdbe8;
  border-radius: var(--radius-sm);
  background: var(--surface);
  padding: .45rem .8rem;
  margin-top: .5rem;
  margin-inline-end: .45rem;
  font-size: .86rem;
}
#context-list li button:hover:not(:disabled), #document-list li button:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-hover);
}

#model-forms {
  display: grid;
  gap: .85rem;
  margin-top: 1.25rem;
}
#model-forms form {
  margin-top: 0;
  border-inline-start: 3px solid var(--accent);
}
#model-latency {
  border: 1px solid var(--accent-border);
  background: linear-gradient(180deg, #f5f9ff 0%, #eef4fc 100%);
}
#model-latency h2 { margin-top: 0; }
#model-latency-status {
  font-size: .88rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
#model-latency-list {
  display: grid;
  gap: .65rem;
  margin-top: .75rem;
  font-variant-numeric: tabular-nums;
}

#review {
  margin: 1.25rem 0;
  padding: 1.15rem 1.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
}
#review h2 { margin-top: 0; }
#meeting-date, #meeting-state, #review-status, #review-coverage {
  color: var(--muted);
  font-size: .92rem;
  font-variant-numeric: tabular-nums;
}

.hh-setup {
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
  padding: 1.2rem 1.3rem;
  margin-bottom: 1rem;
}
.hh-setup h2 { margin-top: 0; }
.hh-setup a { color: var(--accent); font-weight: 600; }
.hh-setup a:hover { color: var(--accent-hover); }
.hh-setup p { margin: .5rem 0; }
#hh-list-help { font-size: .88rem; color: var(--muted); }
#hh-limit { max-width: 8rem; }
#hh-campaign-status:empty { display: none; }
.demo-notice {
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  border-inline-start: 4px solid var(--accent);
  border-radius: var(--radius-sm);
  padding: .75rem 1rem;
  color: #163058;
}
.application-preview {
  display: grid;
  grid-template-columns: minmax(8rem, 1fr) 3fr;
  gap: .5rem 1rem;
  padding: .9rem 1rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
}
.application-preview dt { font-weight: 600; color: var(--muted); font-size: .9rem; }
.application-preview dd { margin: 0; overflow-wrap: anywhere; }
#application-receipt { overflow-wrap: anywhere; font-weight: 600; }
.event-text { white-space: pre-wrap; margin-bottom: 0; }

@media (max-width: 640px) {
  main { margin-top: 1.1rem; padding: 0 .75rem; }
  .application-preview { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; }
}
`;

export const cabinetPage: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
  });
  app.get('/cabinet', async (_req, reply) => reply.redirect('/cabinet/'));
  app.get('/cabinet/', async (_req, reply) => reply
    .header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    .type('text/html; charset=utf-8').send(page));
  app.get('/cabinet/style.css', async (_req, reply) => reply.type('text/css; charset=utf-8').send(style));
  app.get('/cabinet/app.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').send(browserScript));
  app.get<{ Params: { file: string } }>('/cabinet/fonts/:file', async (req, reply) => {
    const data = cabinetFonts.get(req.params.file);
    if (!data) return reply.code(404).send();
    return reply
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .type('font/woff2')
      .send(data);
  });
};
