import { cabinetPracticeCss, cabinetPracticeNav, renderCabinetPractice } from './cabinet-practice-page.js';
import { practiceConfig } from './practice.js';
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
<title>GhostTalk · Кабинет</title>
<link rel="stylesheet" href="/cabinet/style.css">
<script src="/cabinet/app.js" defer></script>
</head>
<body>
<header>
  <a href="/cabinet/" class="brand"><img src="/assets/ghosttalk-avatar.jpg" alt="GhostTalk" class="brand-avatar"><span class="brand-title">GhostTalk <span class="brand-sep">·</span> Кабинет</span></a>
  <div class="header-actions">
    <a href="/" class="header-link">На сайт</a>
    <button id="logout" type="button" class="header-action" hidden>Выйти</button>
  </div>
</header>
<main>
  <p id="notice" role="status">Проверяем вход…</p>
  <button id="retry" type="button" hidden>Повторить</button>
  <section id="desktop-handoff-banner" class="demo-notice" role="region" aria-label="Вход в GhostTalk Desktop" hidden>
    <h2>Подтверждение входа в GhostTalk Desktop</h2>
    <p id="desktop-handoff-text">Приложение GhostTalk Desktop запрашивает вход в ваш аккаунт.</p>
    <div class="actions">
      <button id="desktop-handoff-approve" type="button">Подтвердить вход в приложение</button>
      <button id="desktop-handoff-cancel" type="button" class="secondary">Отмена</button>
    </div>
  </section>
  <section id="login" hidden>
    <h1>Вход в кабинет</h1>
    <p id="desktop-handoff-login-note" class="demo-notice" hidden>Войдите в кабинет, чтобы подтвердить вход в GhostTalk Desktop.</p>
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
    <div class="actions cabinet-tabs" role="navigation" aria-label="Разделы кабинета"><button id="open-settings" type="button" class="secondary tab-btn">Настройки</button>
    <button id="open-documents" type="button" class="secondary tab-btn">Документы</button>
    ${cabinetPracticeNav}
    <button id="open-applications" type="button" class="secondary tab-btn">Подготовка откликов</button>
    <button id="open-billing" type="button" class="secondary tab-btn">Тариф и биллинг</button></div>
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
      <p id="context-char-count" class="field-meta" aria-live="polite">0 / 20 000 символов</p>
      <div id="context-latency-impact" class="rag-latency-card" role="status" aria-live="polite"></div>
      <label for="context-terms">Термины — по одному на строку</label>
      <textarea id="context-terms" rows="3"></textarea>
      <div class="actions"><button id="context-save">Сохранить контекст</button><button id="context-cancel" type="button" class="secondary">Отмена</button></div>
    </form>
    <button id="context-create" type="button" class="secondary">Создать контекст</button>
    <p id="model-reconciliation-notice" class="demo-notice" role="status" hidden></p>
    <section id="model-latency" aria-labelledby="model-latency-heading">
      <div class="status-strip-head">
        <div>
          <h2 id="model-latency-heading">Статус моделей</h2>
          <p id="model-latency-status" role="status">Нет замеров</p>
        </div>
        <button id="refresh-model-latency" type="button" class="secondary">Обновить</button>
      </div>
      <div id="model-latency-list" class="status-strip-grid" aria-live="polite"></div>
    </section>
    <div id="model-forms"></div>
    <section id="account-password-section" aria-labelledby="account-password-heading">
      <h2 id="account-password-heading">Пароль для входа в приложение</h2>
      <p id="account-password-status" role="status">Проверяем статус пароля…</p>
      <p>Пароль позволяет входить в десктопное приложение без кода из письма. Смена или удаление пароля отзывает активные сессии на других устройствах и требует недавнего входа в кабинет по коду.</p>
      <form id="account-password-form">
        <label for="account-password-input">Новый пароль — от 12 до 128 символов</label>
        <input id="account-password-input" type="password" minlength="12" maxlength="128" autocomplete="new-password" required>
        <div class="actions">
          <button id="account-password-save" type="submit">Сохранить пароль</button>
          <button id="account-password-delete" type="button" class="secondary" hidden>Удалить пароль</button>
        </div>
      </form>
    </section>
  </section>
  <section id="documents" hidden>
    <button id="documents-back" type="button" class="secondary">К списку встреч</button>
    <h1>Документы</h1>
    <p>Готовые документы доступны для поиска и попадают в снимок следующих встреч; встреча, которая уже идёт, сохраняет свой прежний снимок и не меняется.</p>
    <section id="semantic-settings" aria-labelledby="semantic-settings-heading">
      <h2 id="semantic-settings-heading">Семантический поиск по документам</h2>
      <p>Для семантического поиска фрагменты готовых документов и текст поискового запроса передаются настроенному серверному провайдеру эмбеддингов только после вашего явного согласия. Отзыв согласия останавливает очередь и удаляет сохранённые векторы и кэш запросов, но отозвать уже переданные ранее фрагменты у внешнего провайдера невозможно.</p>
      <p id="semantic-status" role="status">Проверяем настройки семантического поиска…</p>
      <div class="actions">
        <button id="semantic-enable" type="button">Включить семантический поиск</button>
        <button id="semantic-revoke" type="button" class="secondary" hidden>Отозвать согласие и удалить векторы</button>
      </div>
    </section>
    <p id="documents-quota" class="documents-quota" role="status"></p>
    <div id="documents-latency-impact" class="rag-latency-card" role="status" aria-live="polite"></div>
    <p id="documents-empty" hidden>Нет документов, готовых к поиску. Загрузите TXT, Markdown, PDF или DOCX, затем дождитесь индексации.</p>
    <form id="upload-form">
      <label for="document-file">Файл TXT, Markdown или PDF — до 2 МБ (также поддерживается DOCX)</label>
      <div id="document-dropzone" class="dropzone" tabindex="0" role="button" aria-label="Перетащите файлы сюда или нажмите для выбора">
        <p id="document-dropzone-text" class="dropzone-title">Перетащите файлы сюда или нажмите для выбора</p>
        <p class="dropzone-hint">Поддерживаются .txt, .md, .pdf, .docx · до 2 МБ на файл · можно выбрать несколько</p>
      </div>
      <input id="document-file" type="file" accept=".txt,.md,.markdown,.pdf,.docx" multiple required>
      <p id="upload-progress" class="upload-progress" role="status" hidden></p>
      <button id="upload-submit">Загрузить</button>
    </form>
    <ul id="document-list"></ul>
    <button id="refresh-documents" type="button" class="secondary">Обновить статусы</button>
    <form id="search-form">
      <label for="document-query">Поиск по своим документам</label>
      <input id="document-query" maxlength="2000" required>
      <button>Найти</button>
    </form>
    <p id="search-mode" role="status"></p>
    <ul id="search-results"></ul>
  </section>
  <section id="applications" hidden>
    <button id="applications-back" type="button" class="secondary">К списку встреч</button>
    <h1>Подготовка откликов</h1>
    <div id="application-hub">
      <section id="hh-autopilot" class="hh-autopilot" aria-labelledby="hh-autopilot-heading">
        <div class="status-strip-head">
          <div>
            <h2 id="hh-autopilot-heading">Автоматизация hh.ru (Автопилот)</h2>
            <p id="hh-session-status" role="status">Сессия hh.ru не подключена</p>
            <p id="hh-session-meta" class="field-meta"></p>
          </div>
          <button id="hh-refresh" type="button" class="secondary">Обновить журнал</button>
        </div>

        <div id="hh-user-action-banner" class="hh-user-action-banner" role="alert" hidden>
          <h3>Требуется ручное подтверждение на hh.ru</h3>
          <p id="hh-user-action-text"></p>
          <p class="field-meta">Автопилот никогда не обходит CAPTCHA, вход или двухфакторную защиту. Пройдите проверку в своём браузере на hh.ru, при необходимости загрузите обновлённый storageState.json ниже и нажмите кнопку продолжения.</p>
          <div class="actions">
            <button id="hh-resume-after-action" type="button">Я прошёл проверку — продолжить</button>
          </div>
        </div>

        <div id="hh-daily-counters" class="hh-autopilot-counters" aria-label="Дневные лимиты автопилота">
          <div class="hh-counter-card">
            <span class="hh-counter-label">Обновления резюме (сутки)</span>
            <strong id="hh-counter-resumes">0 / 3</strong>
          </div>
          <div class="hh-counter-card">
            <span class="hh-counter-label">Автоотклики (сутки)</span>
            <strong id="hh-counter-applies">0 / 20</strong>
          </div>
          <div class="hh-counter-card">
            <span class="hh-counter-label">Ответы в чатах (сутки)</span>
            <strong id="hh-counter-chats">0 / 30</strong>
          </div>
        </div>

        <form id="hh-session-form" novalidate>
          <h3>Сессия hh.ru (storageState.json)</h3>
          <p class="field-meta">Сессия шифруется на сервере алгоритмом AES-256-GCM и никогда не возвращается обратно в браузер или логи.</p>
          <label for="hh-session-file">Загрузить файл storageState.json</label>
          <input id="hh-session-file" type="file" accept=".json,application/json">
          <label for="hh-session-json">Или вставьте JSON-содержимое storageState Playwright</label>
          <textarea id="hh-session-json" rows="3" placeholder='{"cookies":[{"name":"hhtoken","value":"...","domain":".hh.ru","path":"/"}]}'></textarea>
          <div class="actions">
            <button id="hh-session-save" type="submit">Сохранить сессию hh.ru</button>
            <button id="hh-session-delete" type="button" class="secondary" hidden>Отключить и удалить сессию</button>
          </div>
          <p id="hh-session-feedback" role="status"></p>
        </form>

        <form id="hh-autopilot-settings-form">
          <h3>Настройки автопилота и дневных лимитов</h3>
          <label class="hh-checkbox-row" for="hh-autopilot-enabled">
            <input id="hh-autopilot-enabled" type="checkbox">
            <span>Включить автопилот hh.ru (автоматический запуск цепочки с учётом лимитов)</span>
          </label>
          <label for="hh-target-role">Целевая должность</label>
          <input id="hh-target-role" maxlength="200" placeholder="Senior Backend Engineer (Node.js / TypeScript)">
          <label for="hh-search-query">Поисковый запрос для вакансий</label>
          <input id="hh-search-query" maxlength="300" placeholder="TypeScript Node.js PostgreSQL">
          <label for="hh-desired-salary">Желаемая зарплата (₽, необязательно)</label>
          <input id="hh-desired-salary" type="number" min="0" max="100000000" step="1000" placeholder="350000">
          <label for="hh-profile-text">Базовый профиль / опыт для адаптации резюме, писем и ответов рекрутерам</label>
          <textarea id="hh-profile-text" maxlength="20000" rows="5" placeholder="Опишите ваш стек, ключевые достижения, формат работы и предпочтения для генерации резюме, сопроводительных писем и ответов в чатах."></textarea>
          <label for="hh-excluded-terms">Стоп-слова и исключённые компании — по одному на строку</label>
          <textarea id="hh-excluded-terms" rows="3" placeholder="Стажировка&#10;Нежелательная компания"></textarea>
          <div class="hh-limits-grid">
            <div>
              <label for="hh-daily-apply-limit">Лимит откликов в сутки (1–100)</label>
              <input id="hh-daily-apply-limit" type="number" min="1" max="100" step="1" value="20" required>
            </div>
            <div>
              <label for="hh-daily-chat-limit">Лимит ответов в чатах (1–100)</label>
              <input id="hh-daily-chat-limit" type="number" min="1" max="100" step="1" value="30" required>
            </div>
            <div>
              <label for="hh-daily-resume-limit">Лимит обновлений резюме (1–20)</label>
              <input id="hh-daily-resume-limit" type="number" min="1" max="20" step="1" value="3" required>
            </div>
          </div>
          <div class="actions">
            <button id="hh-settings-save" type="submit">Сохранить настройки автопилота</button>
          </div>
          <p id="hh-settings-status" role="status"></p>
        </form>

        <div class="hh-controls-block">
          <h3>Запуск и управление цепочкой</h3>
          <p id="hh-job-status" role="status">Активных задач нет</p>
          <div class="actions">
            <button id="hh-run-full-cycle" type="button">Запустить полный цикл</button>
            <button id="hh-run-resume" type="button" class="secondary">Обновить резюме</button>
            <button id="hh-run-apply" type="button" class="secondary">Найти и откликнуться</button>
            <button id="hh-run-chat" type="button" class="secondary">Ответить в чатах</button>
            <button id="hh-stop" type="button" class="secondary">Стоп / Пауза</button>
          </div>
        </div>

        <div class="hh-log-block">
          <h3>Журнал выполненных действий</h3>
          <p id="hh-actions-empty">Действий автопилота пока нет.</p>
          <ul id="hh-actions-list"></ul>
        </div>
      </section>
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
        <p>Настройки сохраняются только в скачанный файл на вашем устройстве, не на сервере. Помощник откроет выбранную вакансию в активной вкладке hh.ru, подставит резюме и отредактированное письмо без автоматической отправки. Проверьте данные и отправьте отклик сами на hh.ru; локальная история расширений хранится только на вашем устройстве — официального API hh.ru и серверной синхронизации аккаунта hh.ru нет.</p>
      </div>
      <div class="demo-isolation">
        <button id="open-application-demo" type="button" class="secondary" aria-controls="application-demo" aria-expanded="false">Открыть демо-стенд (имитация)</button>
        <p id="application-demo-disabled" class="demo-notice" role="status" hidden>Демо-стенд откликов отключён в рабочем режиме. Для ручных откликов на hh.ru используйте расширение браузера выше.</p>
      </div>
      <div id="application-demo" hidden>
      <p class="demo-notice">Имитация · тестовая площадка — работодателю ничего не отправляется, а тестовые записи отделены от реальной локальной истории hh.ru.</p>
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
  <section id="billing" hidden>
    <button id="billing-back" type="button" class="secondary">К списку встреч</button>
    <h1>Тариф и биллинг</h1>
    <div class="billing-grid">
      <div class="billing-card billing-plan-card">
        <div class="billing-plan-head">
          <div>
            <p class="billing-eyebrow">Текущий тариф</p>
            <h2>Бета-доступ · активен</h2>
          </div>
          <span class="status-pill status-green">🟢 Активен</span>
        </div>
        <p class="billing-muted">Полный доступ к ключевым возможностям GhostTalk на время бета-программы.</p>
        <h3>Что входит в тариф</h3>
        <ul class="billing-features">
          <li>Невидимое окно — защита от захвата экрана во время созвона</li>
          <li>Живые подсказки — ответы в реальном времени по ходу беседы</li>
          <li>Документы — база резюме, заметок и поиск по материалам</li>
          <li>Разбор встреч — структурированный итог и пробелы после созвона</li>
        </ul>
        <div class="billing-cta-row">
          <a href="/pricing" class="cta-link">Посмотреть тарифы и условия →</a>
        </div>
      </div>
      <div class="billing-card">
        <p class="billing-eyebrow">Активные модели</p>
        <h2>Профиль для следующих встреч</h2>
        <div id="billing-models-summary" class="billing-models-list">
          <p class="billing-muted">Загружаем активные модели…</p>
        </div>
      </div>
    </div>
  </section>
  <section id="detail" hidden>
    <button id="back" type="button" class="secondary">К списку встреч</button>
    <h1 id="meeting-title"></h1>
    <p id="meeting-date"></p><p id="meeting-state"></p>
    <div id="review"><h2>Разбор встречи</h2><p id="review-status" role="status">Разбор ещё не запрошен.</p><p id="review-progress"></p><div class="actions"><button id="request-review" type="button" class="secondary">Запросить / повторить разбор</button><button id="continue-review" type="button" hidden>Продолжить разбор</button><button id="refresh-review" type="button" class="secondary">Обновить статус</button></div><p id="review-coverage"></p><ul id="review-questions"></ul><div id="review-question-coverage-block" hidden><h3>Вопросы и полнота ответов</h3><ul id="review-question-coverage"></ul></div><div id="review-observed-gaps-block" hidden><h3>Выявленные пробелы</h3><ul id="review-observed-gaps"></ul></div><div id="review-practice-topics-block" hidden><h3>Темы для тренировки</h3><ul id="review-practice-topics"></ul></div></div>
    <details id="demo-review" hidden><summary>Прежний тестовый разбор</summary><p id="demo-review-summary"></p><ul id="demo-review-questions"></ul></details>
    <button id="delete-meeting" type="button" class="secondary" hidden>Удалить историю встречи</button>
    <section id="review-source" hidden><h2>Источник вне текущей страницы</h2><ul id="review-source-event"></ul></section>
    <p id="no-events" hidden>В этой встрече пока нет событий.</p>
    <ol id="events"></ol>
    <button id="events-more" type="button" class="secondary" hidden>Загрузить ещё события</button>
  </section>
  ${renderCabinetPractice(practiceConfig().enabled)}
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
  --bg: #0b0f17;
  --bg-subtle: #0e1420;
  --surface: #111826;
  --surface-tint: #161f30;
  --surface-elevated: #1b263b;
  --ink: #eef3fb;
  --muted: #98a9c3;
  --accent: #7cb4ff;
  --accent-hover: #9bc7ff;
  --accent-ink: #08101d;
  --accent-soft: rgb(124 180 255 / 12%);
  --accent-border: rgb(124 180 255 / 32%);
  --line: rgb(148 174 214 / 16%);
  --line-strong: rgb(148 174 214 / 28%);
  --header-bg: linear-gradient(180deg, rgb(17 24 38 / 96%) 0%, rgb(11 15 23 / 94%) 100%);
  --shadow-card: 0 1px 0 rgb(255 255 255 / 4%) inset, 0 18px 44px rgb(0 0 0 / 38%);
  --shadow-item: 0 1px 0 rgb(255 255 255 / 3%) inset, 0 6px 18px rgb(0 0 0 / 24%);
  --green-bg: rgb(34 197 94 / 14%);
  --green-border: rgb(34 197 94 / 36%);
  --green-ink: #86efac;
  --yellow-bg: rgb(250 204 21 / 14%);
  --yellow-border: rgb(250 204 21 / 36%);
  --yellow-ink: #fde047;
  --red-bg: rgb(248 113 113 / 14%);
  --red-border: rgb(248 113 113 / 38%);
  --red-ink: #fca5a5;
  --radius-sm: 10px;
  --radius-md: 14px;
  --radius-lg: 18px;
  --ease: 150ms cubic-bezier(0.2, 0.8, 0.2, 1);

  font-family: var(--font-sans);
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
  -webkit-font-smoothing: antialiased;
  color-scheme: dark;
  color: var(--ink);
  background: var(--bg);
}

* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  min-height: 100dvh;
  line-height: 1.55;
  background-color: var(--bg);
  background-image:
    radial-gradient(60rem 32rem at 10% -8%, rgb(124 180 255 / 12%), transparent 60%),
    radial-gradient(50rem 28rem at 92% 0%, rgb(86 122 255 / 9%), transparent 58%),
    linear-gradient(180deg, #0b0f17 0%, #0d131f 50%, #0b0f17 100%);
  background-attachment: fixed;
}

header {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--header-bg);
  backdrop-filter: blur(14px);
  color: var(--ink);
  min-height: 64px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: .7rem max(1.25rem, calc((100vw - 68rem)/2));
  border-bottom: 1px solid var(--line);
  box-shadow: 0 10px 30px rgb(0 0 0 / 32%);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: .75rem;
  color: var(--ink);
  font-weight: 650;
  font-size: 1rem;
  letter-spacing: -0.02em;
  text-decoration: none;
}
.brand-avatar {
  width: 34px;
  height: 34px;
  object-fit: cover;
  image-rendering: pixelated;
  border-radius: 10px;
  border: 1px solid var(--accent-border);
  box-shadow: 0 4px 14px rgb(0 0 0 / 35%);
  flex: none;
}
.brand-title {
  display: inline-flex;
  align-items: center;
  gap: .35rem;
}
.brand-sep { color: var(--muted); font-weight: 400; }
.header-actions {
  display: inline-flex;
  align-items: center;
  gap: .75rem;
}
.header-link {
  color: var(--muted);
  text-decoration: none;
  font-size: .88rem;
  font-weight: 500;
  padding: .4rem .7rem;
  border-radius: var(--radius-sm);
  transition: color var(--ease), background-color var(--ease);
}
.header-link:hover {
  color: var(--ink);
  background: rgb(255 255 255 / 6%);
}
.header-action {
  background: var(--surface-tint);
  color: var(--ink);
  border: 1px solid var(--line-strong);
  padding: .45rem .9rem;
  font-size: .88rem;
  font-weight: 550;
}
.header-action:hover:not(:disabled) {
  background: var(--surface-elevated);
  border-color: var(--accent-border);
  color: #ffffff;
  box-shadow: none;
}

main {
  max-width: 68rem;
  margin: 1.85rem auto 3.5rem;
  padding: 0 1.25rem;
}

section {
  background: var(--surface);
  padding: clamp(1.35rem, 3.2vw, 2.25rem);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
}
section section {
  background: var(--surface-tint);
  padding: 1.25rem 1.35rem;
  border-radius: var(--radius-md);
  box-shadow: none;
  margin-top: 1.35rem;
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
  color: #f8fbff;
  overflow-wrap: anywhere;
}
h2 {
  margin: 1.35rem 0 .7rem;
  font-size: 1.12rem;
  font-weight: 650;
  letter-spacing: -0.015em;
  color: #f2f7ff;
}
h3 {
  margin: 1.15rem 0 .5rem;
  font-size: .96rem;
  font-weight: 600;
  color: #dbe7f8;
}
p { color: var(--ink); }

form { display: grid; gap: .7rem; }
label { font-weight: 600; font-size: .9rem; color: #d5e2f5; }
button, input, textarea, select {
  font: inherit;
  border-radius: var(--radius-sm);
  padding: .62rem .92rem;
  transition: background-color var(--ease), border-color var(--ease), color var(--ease), box-shadow var(--ease), transform var(--ease);
}
input, textarea, select {
  min-width: 0;
  background: var(--bg);
  color: var(--ink);
  border: 1px solid var(--line-strong);
}
input:hover:not(:disabled), textarea:hover:not(:disabled), select:hover:not(:disabled) {
  border-color: rgb(124 180 255 / 45%);
}
input:focus-visible, textarea:focus-visible, select:focus-visible {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgb(124 180 255 / 20%);
}
textarea { resize: vertical; }
#settings form, #documents form, #applications form {
  margin-top: 1.1rem;
  padding: 1.15rem 1.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
}
#login form { margin-top: .5rem; padding: 0; border: 0; background: transparent; }

.actions { display: flex; flex-wrap: wrap; gap: .55rem; margin-block: .5rem 1.15rem; }
button {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 650;
  font-size: .92rem;
  border: 1px solid transparent;
  cursor: pointer;
}
button:hover:not(:disabled) {
  background: var(--accent-hover);
  box-shadow: 0 4px 16px rgb(124 180 255 / 26%);
}
button:disabled { opacity: .5; cursor: wait; box-shadow: none; }
.secondary {
  color: var(--ink);
  background: var(--surface-tint);
  border: 1px solid var(--line-strong);
  font-weight: 550;
}
.secondary:hover:not(:disabled) {
  background: var(--surface-elevated);
  border-color: var(--accent-border);
  color: #ffffff;
  box-shadow: none;
}
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

#notice {
  margin: 0 0 1rem;
  padding: .8rem 1.05rem;
  border: 1px solid var(--accent-border);
  border-inline-start: 4px solid var(--accent);
  border-radius: var(--radius-md);
  background: var(--accent-soft);
  color: #dbeafe;
  font-size: .93rem;
  font-weight: 500;
}
#notice:empty { display: none; }
#retry, #back, #settings-back, #documents-back, #applications-back, #application-detail-back, #billing-back {
  margin-bottom: 1rem;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  padding-bottom: 1rem;
  margin-bottom: 1.1rem;
  border-bottom: 1px solid var(--line);
}
.section-head h1 { margin: 0; }
#identity {
  display: inline-flex;
  align-items: center;
  gap: .45rem;
  padding: .36rem .8rem;
  border: 1px solid var(--accent-border);
  border-radius: 999px;
  background: var(--accent-soft);
  color: #dbeafe;
  font-size: .84rem;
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

#history > .actions.cabinet-tabs {
  padding: .45rem;
  gap: .45rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
}
#history > .actions.cabinet-tabs .tab-btn {
  background: transparent;
  border-color: transparent;
  color: var(--muted);
  padding: .52rem .95rem;
  font-size: .9rem;
  font-weight: 550;
}
#history > .actions.cabinet-tabs .tab-btn:hover:not(:disabled) {
  border-color: var(--accent-border);
  background: var(--surface-tint);
  color: var(--ink);
}

ul, ol { list-style: none; padding: 0; margin: .85rem 0; display: grid; gap: .6rem; }
li {
  padding: .92rem 1.05rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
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
  background: var(--surface-elevated);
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
  background: rgb(124 180 255 / 8%);
  color: #ffffff;
  box-shadow: none;
}
#context-list li, #document-list li, #search-results li, #events li {
  background: var(--surface-tint);
  box-shadow: none;
}
#context-list li button, #document-list li button {
  width: auto;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
  padding: .45rem .8rem;
  margin-top: .5rem;
  margin-inline-end: .45rem;
  font-size: .86rem;
}
#context-list li button:hover:not(:disabled), #document-list li button:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: #ffffff;
}

#model-forms {
  display: grid;
  gap: .9rem;
  margin-top: 1.25rem;
}
#model-forms form {
  margin-top: 0;
  border-inline-start: 3px solid var(--accent);
}
#model-latency {
  border: 1px solid var(--accent-border);
  background: linear-gradient(180deg, rgb(22 31 48 / 95%) 0%, rgb(17 24 38 / 95%) 100%);
}
.status-strip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
}
#model-latency h2 { margin: 0; }
#model-latency-status {
  margin: .2rem 0 0;
  font-size: .85rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.status-strip-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(15.5rem, 1fr));
  gap: .85rem;
  margin-top: 1rem;
  font-variant-numeric: tabular-nums;
}
.status-card {
  background: var(--bg-subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  padding: 1rem 1.05rem;
  display: grid;
  gap: .65rem;
}
.status-card[data-status="green"] { border-top: 2px solid #22c55e; }
.status-card[data-status="yellow"] { border-top: 2px solid #facc15; }
.status-card[data-status="red"] { border-top: 2px solid #f87171; }
.status-card-title {
  margin: 0;
  font-size: .94rem;
  font-weight: 650;
  color: #f3f8ff;
}
.status-rows {
  display: grid;
  gap: .4rem;
  margin: 0;
}
.status-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: .65rem;
  font-size: .87rem;
}
.status-row dt {
  color: var(--muted);
  font-weight: 500;
  flex: none;
}
.status-row dd {
  margin: 0;
  color: var(--ink);
  font-weight: 600;
  text-align: right;
  overflow-wrap: anywhere;
}
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: .35rem;
  padding: .18rem .6rem;
  border-radius: 999px;
  font-size: .8rem;
  font-weight: 600;
  white-space: nowrap;
}
.status-green {
  background: var(--green-bg);
  border: 1px solid var(--green-border);
  color: var(--green-ink);
}
.status-yellow {
  background: var(--yellow-bg);
  border: 1px solid var(--yellow-border);
  color: var(--yellow-ink);
}
.status-red {
  background: var(--red-bg);
  border: 1px solid var(--red-border);
  color: var(--red-ink);
}

.billing-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
  gap: 1rem;
  margin-top: 1rem;
}
.billing-card {
  background: var(--surface-tint);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  padding: 1.25rem 1.35rem;
}
.billing-plan-card {
  border-color: var(--accent-border);
  background: linear-gradient(180deg, rgb(22 31 48 / 96%) 0%, rgb(17 24 38 / 96%) 100%);
}
.billing-plan-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: .85rem;
  flex-wrap: wrap;
}
.billing-eyebrow {
  margin: 0 0 .25rem;
  font-size: .78rem;
  font-weight: 650;
  text-transform: uppercase;
  letter-spacing: .06em;
  color: var(--accent);
}
.billing-card h2 { margin: 0 0 .5rem; }
.billing-muted { color: var(--muted); font-size: .92rem; margin: .35rem 0 0; }
.billing-features {
  margin: .75rem 0 1.25rem;
  gap: .5rem;
}
.billing-features li {
  background: var(--bg-subtle);
  padding: .68rem .85rem;
  font-size: .9rem;
  border-inline-start: 3px solid var(--accent);
  box-shadow: none;
}
.billing-models-list {
  display: grid;
  gap: .55rem;
  margin-top: .85rem;
}
.billing-model-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: .75rem;
  padding: .7rem .85rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--bg-subtle);
  font-size: .9rem;
}
.billing-model-row span { color: var(--muted); }
.billing-model-row strong { color: var(--ink); text-align: right; }
.billing-cta-row { margin-top: 1.1rem; }
.cta-link {
  display: inline-flex;
  align-items: center;
  gap: .4rem;
  padding: .62rem 1.05rem;
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: var(--accent-ink);
  text-decoration: none;
  font-weight: 650;
  font-size: .92rem;
  transition: background-color var(--ease), box-shadow var(--ease);
}
.cta-link:hover {
  background: var(--accent-hover);
  box-shadow: 0 4px 16px rgb(124 180 255 / 28%);
}

#review {
  margin: 1.25rem 0;
  padding: 1.15rem 1.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
}
#review h2 { margin-top: 0; }
#meeting-date, #meeting-state, #review-status, #review-coverage, #review-progress, #search-mode, #semantic-status {
  color: var(--muted);
  font-size: .92rem;
  font-variant-numeric: tabular-nums;
}
#search-mode:empty, #review-progress:empty, #documents-quota:empty, #documents-latency-impact:empty, #context-latency-impact:empty { display: none; }
.field-meta {
  margin: .35rem 0 .6rem;
  font-size: .85rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.documents-quota {
  margin: .75rem 0;
  padding: .65rem .9rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--bg-subtle);
  color: var(--muted);
  font-size: .88rem;
  font-variant-numeric: tabular-nums;
}
.rag-latency-card {
  margin: .75rem 0 1rem;
  padding: .85rem 1rem;
  border-radius: var(--radius-md);
  border: 1px solid var(--line);
  background: var(--surface-tint);
  display: grid;
  gap: .35rem;
}
.rag-latency-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .65rem;
  flex-wrap: wrap;
}
.rag-latency-title {
  font-weight: 600;
  font-size: .92rem;
  color: var(--ink);
}
.rag-latency-right {
  display: inline-flex;
  align-items: center;
  gap: .5rem;
  flex-wrap: wrap;
}
.rag-latency-delta {
  font-weight: 700;
  font-size: .95rem;
  font-variant-numeric: tabular-nums;
  color: var(--ink);
}
.rag-latency-meta {
  margin: 0;
  font-size: .84rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.dropzone {
  margin: .4rem 0 .65rem;
  padding: 1.15rem 1rem;
  border: 1.5px dashed var(--line-strong);
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  text-align: center;
  cursor: pointer;
  transition: border-color var(--ease), background-color var(--ease);
}
.dropzone:hover, .dropzone:focus-visible, .dropzone.dragover {
  border-color: var(--accent);
  background: var(--accent-soft);
  outline: none;
}
.dropzone-title {
  margin: 0 0 .25rem;
  font-weight: 600;
  font-size: .94rem;
  color: var(--ink);
}
.dropzone-hint {
  margin: 0;
  font-size: .84rem;
  color: var(--muted);
}
.upload-progress {
  margin: .45rem 0;
  font-size: .88rem;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.doc-item {
  display: grid;
  gap: .45rem;
}
.doc-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .5rem;
  flex-wrap: wrap;
}
.doc-item-title {
  font-weight: 600;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.doc-item-badges {
  display: inline-flex;
  align-items: center;
  gap: .4rem;
  flex-wrap: wrap;
}
.doc-format-badge {
  display: inline-flex;
  align-items: center;
  padding: .12rem .45rem;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: var(--bg-subtle);
  color: var(--muted);
  font-size: .74rem;
  font-weight: 650;
  text-transform: uppercase;
  letter-spacing: .04em;
}
.doc-item-meta {
  margin: 0;
  font-size: .84rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.doc-item-error {
  margin: 0;
  font-size: .85rem;
  color: var(--red-ink);
}
.demo-isolation { margin-top: .75rem; }

.hh-autopilot {
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-tint);
  padding: 1.2rem 1.3rem;
  margin-bottom: 1.25rem;
  display: grid;
  gap: 1.1rem;
}
.hh-autopilot h2, .hh-autopilot h3 { margin-top: 0; margin-bottom: .4rem; }
.hh-user-action-banner {
  border: 1px solid #f59e0b;
  border-inline-start: 4px solid #f59e0b;
  border-radius: var(--radius-sm);
  background: rgb(245 158 11 / 12%);
  padding: .9rem 1rem;
}
.hh-autopilot-counters {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
  gap: .65rem;
}
.hh-counter-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  padding: .65rem .85rem;
  display: grid;
  gap: .2rem;
}
.hh-counter-label { font-size: .82rem; color: var(--muted); }
.hh-counter-card strong { font-size: 1.05rem; font-variant-numeric: tabular-nums; }
.hh-checkbox-row {
  display: flex;
  align-items: center;
  gap: .55rem;
  cursor: pointer;
  margin: .35rem 0 .65rem;
}
.hh-checkbox-row input[type="checkbox"] { width: auto; margin: 0; }
.hh-limits-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
  gap: .75rem;
  margin-top: .4rem;
}
#hh-session-feedback:empty, #hh-settings-status:empty, #hh-session-meta:empty { display: none; }
.hh-action-meta { font-size: .84rem; color: var(--muted); margin-top: .2rem; }
.hh-action-link { color: var(--accent); font-weight: 600; margin-inline-start: .45rem; }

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
  padding: .78rem 1rem;
  color: #dbeafe;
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
blockquote {
  margin: .45rem 0;
  padding: .5rem .85rem;
  border-inline-start: 3px solid var(--accent-border);
  background: var(--bg-subtle);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  color: #cbd5e1;
}

@media (max-width: 640px) {
  main { margin-top: 1.1rem; padding: 0 .75rem; }
  .application-preview { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; }
}
${cabinetPracticeCss}
`;

export const cabinetPage: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
  });
  app.get('/cabinet', async (_req, reply) => reply.redirect('/cabinet/'));
  app.get('/cabinet/', async (_req, reply) => reply
    .header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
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
