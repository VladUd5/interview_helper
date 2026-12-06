import type { FastifyPluginAsync } from 'fastify';
import { browserScript } from './cabinet-browser.js';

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
<header><a href="/cabinet/" class="brand">Кабинет встреч</a><button id="logout" type="button" hidden>Выйти</button></header>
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
:root { font-family: system-ui, sans-serif; color: #172a25; background: #f1f5f2; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; }
header { background: #16352f; color: #fff; min-height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: .65rem max(1rem, calc((100vw - 58rem)/2)); }
.brand { color: inherit; font-weight: 700; text-decoration: none; }
main { max-width: 58rem; margin: 2rem auto; padding: 0 1rem; }
section { background: #fff; padding: clamp(1rem, 4vw, 2.4rem); border: 1px solid #d3dfd8; border-radius: 1rem; }
#login { max-width: 29rem; margin-inline: auto; }
h1 { margin: 0 0 1rem; font-size: clamp(1.5rem, 5vw, 2.2rem); overflow-wrap: anywhere; }
form { display: grid; gap: .65rem; }
label { font-weight: 600; }
button, input, textarea, select { font: inherit; border-radius: .5rem; padding: .65rem .85rem; }
input, textarea, select { min-width: 0; border: 1px solid #829b90; }
textarea { resize: vertical; }
#settings form, #documents form, #applications form { margin-top: 1rem; }
.actions { display: flex; flex-wrap: wrap; gap: .5rem; }
button { background: #23604e; color: #fff; border: 1px solid transparent; cursor: pointer; }
button:disabled { opacity: .65; cursor: wait; }
.secondary { color: #16352f; background: #e4efe9; }
:focus-visible { outline: 3px solid #a75100; outline-offset: 3px; }
#notice:empty { display: none; }
#retry, #back { margin-bottom: 1rem; }
.section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
#identity { color: #465d53; overflow-wrap: anywhere; }
ul, ol { list-style: none; padding: 0; }
li { border-top: 1px solid #d3dfd8; padding: .8rem 0; overflow-wrap: anywhere; }
li button { width: 100%; text-align: left; background: #eaf3ee; color: #16352f; }
.hh-setup { border: 1px solid #d3dfd8; border-radius: .5rem; padding: 1rem; }
.hh-setup h2 { margin-top: 0; }
.hh-setup a { color: #16352f; font-weight: 600; }
.hh-setup p { margin: .5rem 0; }
#hh-list-help { font-size: .9rem; color: #465d53; }
#hh-limit { max-width: 8rem; }
#hh-campaign-status:empty { display: none; }
.demo-notice { background: #eaf3ee; border-inline-start: 4px solid #23604e; padding: .7rem 1rem; }
.application-preview { display: grid; grid-template-columns: minmax(7rem, 1fr) 3fr; gap: .45rem 1rem; }
.application-preview dt { font-weight: 600; }
.application-preview dd { margin: 0; overflow-wrap: anywhere; }
#application-receipt { overflow-wrap: anywhere; font-weight: 600; }
.event-text { white-space: pre-wrap; margin-bottom: 0; }
`;

export const cabinetPage: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
  });
  app.get('/cabinet', async (_req, reply) => reply.redirect('/cabinet/'));
  app.get('/cabinet/', async (_req, reply) => reply
    .header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    .type('text/html; charset=utf-8').send(page));
  app.get('/cabinet/style.css', async (_req, reply) => reply.type('text/css; charset=utf-8').send(style));
  app.get('/cabinet/app.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').send(browserScript));
};
