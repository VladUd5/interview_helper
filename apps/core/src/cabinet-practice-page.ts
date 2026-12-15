const stageOptions = `
  <option value="recruiter">Разговор с рекрутером</option>
  <option value="behavioral">Поведенческое интервью</option>
  <option value="technical">Техническое интервью</option>
  <option value="system_design">Проектирование систем</option>`;

export const cabinetPracticeNav = `
  <button id="open-goals" type="button" class="secondary tab-btn">Цели</button>
  <button id="open-practice" type="button" class="secondary tab-btn">Тренировки</button>`;

export function renderCabinetPractice(practiceEnabled: boolean): string {
  return `
  <section id="goals" class="practice-area" aria-labelledby="goals-title" hidden>
    <div class="actions practice-navigation">
      <button id="goals-back" type="button" class="secondary">К моим встречам</button>
      <button id="goals-practice" type="button" class="secondary">К тренировкам</button>
    </div>
    <div class="section-head practice-head">
      <h1 id="goals-title" tabindex="-1">Цели</h1>
      <button id="goal-create" type="button">Создать цель</button>
    </div>
    <p id="goals-status" role="status" class="practice-status"></p>
    <button id="goals-reload" type="button" class="secondary" hidden>Обновить цели</button>
    <div class="practice-card practice-highlight">
      <h2>Следующая встреча</h2>
      <p id="goal-selected"></p>
      <p class="practice-muted">Цель и её контекст применяются только к следующим встречам, не меняя уже начатые.</p>
      <button id="goal-clear" type="button" class="secondary" hidden>Снять выбранную цель</button>
    </div>
    <form id="goal-form" class="practice-card" hidden>
      <h2 id="goal-form-title">Новая цель</h2>
      <label for="goal-title">Название</label>
      <input id="goal-title" maxlength="200" required>
      <div class="practice-grid">
        <div><label for="goal-company">Компания</label><input id="goal-company" maxlength="200"></div>
        <div><label for="goal-role">Должность</label><input id="goal-role" maxlength="200"></div>
        <div><label for="goal-stage">Этап</label><select id="goal-stage">${stageOptions}</select></div>
        <div><label for="goal-language">Язык интервью</label><select id="goal-language"><option value="ru">Русский</option><option value="en">Английский</option></select></div>
        <div><label for="goal-context">Контекст из кабинета</label><select id="goal-context"><option value="">Без привязки</option></select></div>
        <div><label for="goal-scheduled">Дата встречи (необязательно)</label><input id="goal-scheduled" type="datetime-local" max="9999-12-31T23:59"></div>
      </div>
      <label for="goal-description">Описание вакансии</label>
      <textarea id="goal-description" rows="5" maxlength="20000"></textarea>
      <div class="actions">
        <button id="goal-save" type="submit">Сохранить цель</button>
        <button id="goal-cancel" type="button" class="secondary">Отмена</button>
      </div>
    </form>
    <h2>Мои цели</h2>
    <p id="goals-empty" class="practice-muted" hidden>Целей пока нет. Создайте цель, чтобы связать встречи и тренировки с вакансией.</p>
    <ul id="goal-list" class="practice-list"></ul>
    <button id="goal-more" type="button" class="secondary" hidden>Показать ещё цели</button>
  </section>
  <section id="practice" class="practice-area" aria-labelledby="practice-title" data-enabled="${practiceEnabled}" hidden>
    <div class="actions practice-navigation">
      <button id="practice-back" type="button" class="secondary">К моим встречам</button>
      <button id="practice-goals" type="button" class="secondary">К целям</button>
      <button id="practice-review-back" type="button" class="secondary" hidden>К разбору встречи</button>
    </div>
    <h1 id="practice-title" tabindex="-1">Текстовые тренировки</h1>
    <p class="practice-muted">Тренировки не попадают в историю реальных встреч.</p>
    <div id="practice-disabled" class="practice-card practice-highlight" ${practiceEnabled ? 'hidden' : ''}>
      <h2>Тренировки пока выключены</h2>
      <p>Можно подготовить цели и посмотреть сохранённые тренировки. Новые вопросы и оценки не генерируются.</p>
      <details><summary>Как проходит тренировка</summary><p>Выберите цель, этап и от 3 до 10 вопросов. После ответа появятся замечания с цитатой из вашего ответа, а в конце — разбор по всем ответам. Это описание режима, а не результаты тренировки.</p></details>
    </div>
    <p id="practice-status" role="status" class="practice-status"></p>
    <button id="practice-reload" type="button" class="secondary" hidden>Обновить</button>
    <div id="practice-dashboard">
      <div id="practice-resume-card" class="practice-card practice-highlight" hidden>
        <h2>Незавершённая тренировка</h2>
        <p id="practice-resume-title"></p>
        <button id="practice-resume" type="button">Открыть тренировку</button>
      </div>
      <form id="practice-start" class="practice-card practice-highlight" ${practiceEnabled ? '' : 'hidden'}>
        <h2>Новая тренировка</h2>
        <p id="practice-focus" class="practice-muted" hidden></p>
        <button id="practice-clear-focus" type="button" class="secondary" hidden>Убрать тему</button>
        <div class="practice-grid">
          <div><label for="practice-goal">Цель</label><select id="practice-goal" required></select></div>
          <div><label for="practice-stage">Этап</label><select id="practice-stage">${stageOptions}</select></div>
          <div><label for="practice-count">Количество вопросов</label><input id="practice-count" type="number" inputmode="numeric" min="3" max="10" step="1" value="3" required></div>
        </div>
        <p id="practice-no-goals" class="practice-muted" hidden>Сначала создайте цель в кабинете.</p>
        <div class="actions">
          <button id="practice-begin" type="submit" disabled>Начать тренировку</button>
        </div>
      </form>
      <div class="practice-filter"><label for="practice-filter">История и прогресс по цели</label><select id="practice-filter"><option value="">Все цели</option></select><button id="practice-goal-more" type="button" class="secondary" hidden>Загрузить ещё цели</button></div>
      <div class="practice-dashboard-grid">
        <div class="practice-card">
          <h2>История тренировок</h2>
          <p id="practice-history-empty" class="practice-muted" hidden>Для этого выбора тренировок ещё нет.</p>
          <ul id="practice-history" class="practice-list"></ul>
          <button id="practice-more" type="button" class="secondary" hidden>Показать ещё тренировки</button>
        </div>
        <div class="practice-card">
          <h2>Прогресс по этапам</h2>
          <p id="practice-progress-note" class="practice-muted"></p>
          <div id="practice-progress"></div>
        </div>
      </div>
    </div>
    <article id="practice-workspace" class="practice-card" aria-labelledby="practice-session-title" hidden>
      <button id="practice-history-back" type="button" class="secondary">К списку тренировок</button>
      <h2 id="practice-session-title" tabindex="-1"></h2>
      <p id="practice-session-test" class="practice-status" hidden>Тестовая тренировка. Её результаты отделены от обычного прогресса.</p>
      <p id="practice-session-meta" class="practice-muted"></p>
      <p id="practice-working" role="status"></p>
      <h3 id="practice-question" tabindex="-1" hidden></h3>
      <form id="practice-answer-form" hidden>
        <label for="practice-answer">Ваш ответ</label>
        <textarea id="practice-answer" rows="6" maxlength="6000" required></textarea>
        <button id="practice-submit" type="submit">Отправить ответ</button>
      </form>
      <div class="actions">
        <button id="practice-refresh" type="button" class="secondary" hidden>Обновить тренировку</button>
        <button id="practice-retry" type="button" hidden>Повторить обработку</button>
        <button id="practice-end" type="button" class="secondary" hidden>Прервать тренировку</button>
        <a id="practice-export" class="practice-export" download hidden>Скачать разбор (JSON)</a>
      </div>
      <h3 id="practice-feedback-title" hidden>Разбор ответов</h3>
      <ol id="practice-feedback" class="practice-list"></ol>
    </article>
  </section>`;
}

export const cabinetPracticeCss = `
.practice-area { overflow-wrap: anywhere; }
.practice-area .practice-navigation { margin-block: 0 1.15rem; }
.practice-area .practice-head { align-items: center; gap: .8rem; }
.practice-area .practice-head h1 { margin-bottom: 0; }
.practice-area .practice-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  padding: clamp(.85rem, 3vw, 1.5rem);
  background: var(--surface-tint);
  min-width: 0;
  margin-block: .85rem 1rem;
}
.practice-area .practice-card h2 { margin-top: 0; }
.practice-area .practice-highlight { border-inline-start: 3px solid var(--accent); }
.practice-area .practice-muted { color: var(--muted); }
.practice-area .practice-status {
  padding: .65rem .85rem;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
}
.practice-area .practice-status:empty, .practice-area #practice-working:empty { display: none; }
.practice-area .practice-grid, .practice-area .practice-dashboard-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: .85rem 1rem;
}
.practice-area .practice-grid > div, .practice-area .practice-filter {
  display: grid;
  gap: .32rem;
  min-width: 0;
}
.practice-area .practice-filter { max-width: 28rem; margin-top: 1.15rem; }
.practice-area .practice-list { list-style: none; margin: .5rem 0; padding: 0; }
.practice-area .practice-list > li {
  margin: 0;
  padding: .75rem 0;
  border-top: 1px solid var(--line);
}
.practice-area .practice-list > li > p { margin-block: .2rem .55rem; }
.practice-area .practice-list .actions { margin-block: .6rem 0; }
.practice-area li button, #review-practice-topics .practice-from-review {
  width: auto;
  max-width: 100%;
  padding: .55rem .75rem;
  border-radius: var(--radius-sm);
  overflow-wrap: anywhere;
}
#review-practice-topics .practice-from-review { margin: .2rem .45rem .2rem 0; }
.practice-area summary { cursor: pointer; }
.practice-area #practice-question { white-space: pre-wrap; font-size: 1.2rem; color: var(--ink); }
.practice-area .practice-answer-text { white-space: pre-wrap; }
.practice-area .practice-feedback-block { margin-block: .6rem; }
.practice-area .practice-feedback-block p { margin-block: .45rem; }
.practice-area .practice-rubric { padding-inline-start: 1.3rem; }
.practice-area .practice-rubric li { margin-block: .35rem; }
.practice-area .practice-export { display: inline-flex; align-items: center; padding: .58rem .75rem; color: var(--accent); }
.practice-area #practice-session-title { margin-top: 1rem; }
@media (max-width: 680px) {
  .practice-area .practice-grid, .practice-area .practice-dashboard-grid { grid-template-columns: 1fr; gap: .45rem; }
  .practice-area .practice-dashboard-grid > .practice-card { margin-block: .45rem; }
}
`;
