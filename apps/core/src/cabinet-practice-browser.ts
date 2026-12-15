export const cabinetPracticeScript = String.raw`
const {
  openCabinetGoals, openCabinetPractice, leaveCabinetPractice, resetCabinetPractice, appendCabinetPracticeTopic,
} = (() => {
  const enabled = byId('practice').dataset.enabled === 'true';
  const goalsPath = '/goals';
  const sessionsPath = '/practice/sessions';
  const selectedPath = '/account/goal';
  const pageLimit = 20;
  const pollDelay = 2500;
  const stages = {
    recruiter: 'Разговор с рекрутером',
    behavioral: 'Поведенческое интервью',
    technical: 'Техническое интервью',
    system_design: 'Проектирование систем',
  };
  const stateLabels = { active: 'Идёт', completed: 'Завершена', abandoned: 'Прервана' };
  const rubricLabels = {
    relevance: 'Ответ по существу',
    structure: 'Структура',
    specificity: 'Конкретность',
    accuracy: 'Обоснованность',
  };
  const failureLabels = {
    provider_unavailable: 'Сервис временно недоступен. Повторите обработку.',
    invalid_feedback: 'Модель не вернула корректный результат. Повторите обработку.',
    quota_exhausted: 'Лимит тренировки исчерпан. Можно повторить обработку после восстановления доступа.',
    access_denied: 'Не удалось продолжить с текущими настройками доступа.',
  };

  let goals = [];
  let goalCursor = null;
  let historyCursor = null;
  let selectedGoal = null;
  let contexts = [];
  let editingGoal = null;
  let editorBaseline = '';
  let filterGoal = '';
  let activeSession = null;
  let session = null;
  let focus = null;
  let viewName = '';
  let operation = null;
  let pollTimer = 0;
  let draftTurn = null;
  let startAttempt = null;
  let answerAttempt = null;

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function button(label, click, className = 'secondary') {
    const element = node('button', label, className);
    element.type = 'button';
    element.onclick = () => click(element);
    return element;
  }

  function showText(id, text) {
    const element = byId(id);
    if (element.textContent !== text) element.textContent = text;
  }

  function formatDate(value) {
    const timestamp = value ? Date.parse(value) : NaN;
    return Number.isFinite(timestamp) ? date.format(timestamp) : '';
  }

  function pagePath(path, cursor, goalId = '') {
    const query = new URLSearchParams({ limit: String(pageLimit) });
    if (cursor) query.set('cursor', cursor);
    if (goalId) query.set('goalId', goalId);
    return path + '?' + query.toString();
  }

  function goalPath(id) { return goalsPath + '/' + encodeURIComponent(id); }
  function sessionPath(id) { return sessionsPath + '/' + encodeURIComponent(id); }

  function status(message = '', retry = null) {
    if (!viewName) return;
    showText(viewName + '-status', message);
    const reload = byId(viewName + '-reload');
    reload.hidden = !retry;
    reload.onclick = retry ? () => retry(reload) : null;
  }

  function errorMessage(error) {
    if (error.code === 'quota_exhausted' || error.status === 429) return 'Лимит запросов исчерпан. Проверьте тариф или повторите позже.';
    if (error.code === 'entitlement_required' || error.status === 402) return 'На текущем тарифе эта операция недоступна.';
    if (error.code === 'consent_required') return 'Для тренировки нужно принять актуальные условия в настройках аккаунта.';
    if (error.status === 403) return 'Доступ к операции ограничен. Проверьте тариф, остаток лимитов и настройки согласия.';
    if (error.status === 404) return 'Запись или источник недоступны. Обновите список и проверьте выбранную цель.';
    if (error.status === 409) return 'Данные изменились или есть незавершённая тренировка. Обновите данные.';
    if (error.status === 400) return 'Проверьте заполненные поля. Для темы из разбора нужна подтверждённая цитата.';
    if (error.status === 503) return 'Тренировки сейчас недоступны. Попробуйте позже.';
    return 'Не удалось выполнить запрос. Проверьте соединение и попробуйте снова.';
  }

  async function action(work, submitter, recover = null) {
    if (operation || !viewName) return;
    const target = viewName;
    const savedView = viewVersion;
    const savedSession = sessionVersion;
    const ticket = { submitter };
    operation = ticket;
    const live = () => viewName === target && viewVersion === savedView && sessionVersion === savedSession;
    if (submitter) submitter.disabled = true;
    status();
    try {
      await work(live);
    } catch (error) {
      if (!live() || error.stale) return;
      if (error.status === 401) signedOut('Сессия закончилась. Войдите снова.');
      else status(errorMessage(error), recover);
    } finally {
      if (operation === ticket) {
        operation = null;
        if (submitter) submitter.disabled = false;
        if (target === 'practice') updateStartButton();
      }
    }
  }

  function leaveCabinetPractice(next) {
    clearTimeout(pollTimer);
    pollTimer = 0;
    if (operation?.submitter) operation.submitter.disabled = false;
    operation = null;
    viewName = next === 'goals' || next === 'practice' ? next : '';
  }

  function cancelGoalEdit() {
    byId('goal-form').reset();
    byId('goal-form').hidden = true;
    editingGoal = null;
    editorBaseline = '';
  }

  function clearSession() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    session = null;
    draftTurn = null;
    byId('practice-answer').value = '';
    byId('practice-answer').readOnly = false;
    byId('practice-feedback').replaceChildren();
    byId('practice-export').removeAttribute('href');
    for (const id of ['practice-session-title', 'practice-session-meta', 'practice-working', 'practice-question']) {
      showText(id, '');
    }
    byId('practice-workspace').hidden = true;
    byId('practice-dashboard').hidden = false;
    renderReviewBack();
  }

  function resetCabinetPractice() {
    leaveCabinetPractice('');
    goals = [];
    contexts = [];
    goalCursor = historyCursor = null;
    selectedGoal = null;
    filterGoal = '';
    activeSession = null;
    focus = startAttempt = answerAttempt = null;
    cancelGoalEdit();
    clearSession();
    byId('practice-start').reset();
    for (const id of ['goal-list', 'goal-context', 'practice-goal', 'practice-filter', 'practice-history', 'practice-progress']) {
      byId(id).replaceChildren();
    }
    for (const id of ['goals-status', 'goal-selected', 'practice-status', 'practice-focus', 'practice-progress-note', 'practice-resume-title']) {
      showText(id, '');
    }
    for (const id of ['goals-reload', 'practice-reload']) {
      byId(id).onclick = null;
      byId(id).hidden = true;
    }
  }

  function saveGoals(page, reset) {
    const merged = new Map((reset ? [] : goals).map(goal => [goal.id, goal]));
    for (const goal of page.goals) merged.set(goal.id, goal);
    goals = Array.from(merged.values());
    goalCursor = page.nextCursor;
  }

  function goalDetails(goal) {
    return [goal.company, goal.role, stages[goal.stage], formatDate(goal.scheduledAt)].filter(Boolean).join(' · ');
  }

  function renderGoals() {
    showText('goal-selected', selectedGoal
      ? [selectedGoal.title, selectedGoal.role, stages[selectedGoal.stage]].filter(Boolean).join(' · ')
      : 'Цель не выбрана');
    byId('goal-clear').hidden = !selectedGoal;
    byId('goal-more').hidden = !goalCursor;
    byId('goals-empty').hidden = goals.length > 0;
    byId('goal-list').replaceChildren(...goals.map(goal => {
      const row = node('li');
      row.append(node('strong', goal.title));
      row.append(node('p', [goalDetails(goal), goal.archivedAt ? 'В архиве' : ''].filter(Boolean).join(' · '), 'practice-muted'));
      if (goal.archivedAt) return row;
      const group = node('div', undefined, 'actions');
      if (selectedGoal?.id === goal.id) group.append(node('span', '✓ Для следующей встречи'));
      else group.append(button('Выбрать для встречи', control => selectGoal(goal.id, control)));
      group.append(button('Изменить', control => editGoal(goal.id, control)));
      if (enabled) group.append(button('Тренировать', () => {
        if (confirmGoalDiscard()) void openPractice({ goalId: goal.id });
      }));
      group.append(button('Архивировать', control => archiveGoal(goal, control)));
      row.append(group);
      return row;
    }));
  }

  async function loadGoals(live) {
    const [first, selected, contextPage] = await Promise.all([
      api(pagePath(goalsPath)), api(selectedPath), api('/settings/contexts'),
    ]);
    if (!live()) return;
    saveGoals(first, true);
    selectedGoal = selected.goal;
    contexts = contextPage.contexts.map(({ id, title }) => ({ id, title }));
    renderGoals();
  }

  function reloadGoals(control) { return action(loadGoals, control, reloadGoals); }

  async function openGoals() {
    view('goals');
    notice();
    cancelGoalEdit();
    goals = [];
    selectedGoal = null;
    goalCursor = null;
    byId('goal-list').replaceChildren();
    byId('goals-empty').hidden = true;
    byId('goal-more').hidden = true;
    byId('goal-clear').hidden = true;
    showText('goal-selected', 'Загружаем выбранную цель…');
    byId('goals-title').focus();
    await action(async live => {
      status('Загружаем цели…');
      await loadGoals(live);
      if (live()) status();
    }, undefined, reloadGoals);
  }

  function selectGoal(id, control) {
    return action(async live => {
      const { goal } = await api(selectedPath, 'PUT', { goalId: id });
      if (!live()) return;
      selectedGoal = goal;
      renderGoals();
      byId('goals-title').focus();
      status(goal ? 'Цель выбрана для следующих встреч.' : 'Выбор цели снят.');
    }, control, reloadGoals);
  }

  function goalDraft() {
    return {
      title: byId('goal-title').value.trim(),
      company: byId('goal-company').value.trim(),
      role: byId('goal-role').value.trim(),
      stage: byId('goal-stage').value,
      language: byId('goal-language').value,
      contextId: byId('goal-context').value || null,
      jobDescription: byId('goal-description').value,
      scheduledAt: byId('goal-scheduled').value || null,
    };
  }

  function confirmGoalDiscard() {
    return byId('goal-form').hidden || editorBaseline === JSON.stringify(goalDraft())
      || window.confirm('Отбросить несохранённые изменения цели?');
  }

  function localDate(value) {
    const timestamp = value ? Date.parse(value) : NaN;
    if (!Number.isFinite(timestamp)) return '';
    const time = new Date(timestamp);
    time.setMinutes(time.getMinutes() - time.getTimezoneOffset());
    return time.toISOString().slice(0, 16);
  }

  function showGoalEditor(goal = null) {
    const form = byId('goal-form');
    form.reset();
    editingGoal = goal?.id || null;
    byId('goal-context').replaceChildren(new Option('Без привязки', ''),
      ...contexts.map(context => new Option(context.title, context.id)));
    byId('goal-title').value = goal?.title || '';
    byId('goal-company').value = goal?.company || '';
    byId('goal-role').value = goal?.role || '';
    byId('goal-description').value = goal?.jobDescription || '';
    byId('goal-stage').value = goal?.stage || 'recruiter';
    byId('goal-language').value = goal?.language || 'ru';
    byId('goal-context').value = goal?.contextId || '';
    byId('goal-scheduled').value = localDate(goal?.scheduledAt);
    showText('goal-form-title', goal ? 'Изменить цель' : 'Новая цель');
    form.hidden = false;
    editorBaseline = JSON.stringify(goalDraft());
    byId('goal-title').focus();
  }

  function editGoal(id, control) {
    if (!confirmGoalDiscard()) return;
    return action(async live => {
      const { goal } = await api(goalPath(id));
      if (!live()) return;
      if (goal.archivedAt) { await loadGoals(live); return; }
      showGoalEditor(goal);
    }, control, reloadGoals);
  }

  function archiveGoal(goal, control) {
    if (!window.confirm('Архивировать цель? Разборы и тренировки останутся в истории.')) return;
    return action(async live => {
      const { goal: archived } = await api(goalPath(goal.id), 'DELETE');
      if (!live()) return;
      goals = goals.map(item => item.id === goal.id ? archived : item);
      if (selectedGoal?.id === goal.id) selectedGoal = null;
      if (editingGoal === goal.id) cancelGoalEdit();
      renderGoals();
      byId('goals-title').focus();
      status('Цель в архиве. История тренировок сохранена.');
    }, control, reloadGoals);
  }

  function renderPracticeOptions(preferredGoal = '') {
    const selectable = goals.filter(goal => !goal.archivedAt);
    const goalInput = byId('practice-goal');
    const previous = preferredGoal || goalInput.value;
    goalInput.replaceChildren(new Option('Выберите цель', ''), ...selectable.map(goal => new Option(goal.title, goal.id)));
    const fallback = selectedGoal?.id || '';
    goalInput.value = [previous, fallback, selectable[0]?.id].find(id => selectable.some(goal => goal.id === id)) || '';
    byId('practice-goal-more').hidden = !goalCursor;
    byId('practice-no-goals').hidden = Boolean(selectable.length || goalCursor);
    const filterInput = byId('practice-filter');
    filterInput.replaceChildren(new Option('Все цели', ''), ...goals.map(goal =>
      new Option(goal.title + (goal.archivedAt ? ' (в архиве)' : ''), goal.id)));
    filterInput.value = filterGoal;
    updateStartButton();
  }

  function updateStartButton() {
    byId('practice-begin').disabled = !enabled || !byId('practice-goal').value || Boolean(operation || activeSession);
  }

  function renderResume(item) {
    activeSession = item || null;
    byId('practice-resume-card').hidden = !activeSession;
    showText('practice-resume-title', item
      ? [item.goalSnapshot.title, stages[item.stage], item.testOnly ? 'Тестовая' : ''].filter(Boolean).join(' · ')
      : '');
    updateStartButton();
  }

  function syncPracticeStage() {
    const goal = goals.find(item => item.id === byId('practice-goal').value);
    if (goal) byId('practice-stage').value = goal.stage;
  }

  function reviewSourceId() {
    const id = session ? session.goalSnapshot.reviewMeetingId : focus?.reviewMeetingId;
    return UUID_RE.test(id || '') ? id : null;
  }

  function renderReviewBack() {
    byId('practice-review-back').hidden = !reviewSourceId();
  }

  function setFocus(seed) {
    focus = seed?.topic ? seed : null;
    showText('practice-focus', focus ? (focus.reviewMeetingId ? 'Тема из разбора встречи: ' : 'Тема для повтора: ') + focus.topic : '');
    byId('practice-focus').hidden = !focus;
    byId('practice-clear-focus').hidden = !focus;
    renderReviewBack();
  }

  function renderHistory(page, reset) {
    const list = byId('practice-history');
    if (reset) list.replaceChildren();
    if (reset && !filterGoal) renderResume(page.sessions.find(item => item.state === 'active'));
    const seen = new Set(Array.from(list.children, row => row.dataset.session));
    for (const item of page.sessions) {
      if (seen.has(item.id)) continue;
      const row = node('li');
      row.dataset.session = item.id;
      row.append(button(item.goalSnapshot.title, control => openSession(item.id, control)));
      row.append(node('p', [
        formatDate(item.startedAt), stages[item.stage], stateLabels[item.state], item.testOnly ? 'Тестовая' : '',
      ].filter(Boolean).join(' · '), 'practice-muted'));
      if (item.state === 'active') {
        row.append(button('Продолжить', control => openSession(item.id, control)));
      }
      list.append(row);
    }
    historyCursor = page.nextCursor;
    byId('practice-history-empty').hidden = list.childElementCount > 0;
    byId('practice-more').hidden = !historyCursor;
  }

  function sample(row) {
    return (row.averageScore === null ? 'Без оценки' : row.averageScore + '/100') + ' · оценено ответов: ' + row.sampleSize;
  }

  function progressSection(stage, testOnly) {
    const section = node('details', undefined, 'practice-feedback-block');
    section.append(node('summary', stages[stage.stage] + ' · ' + sample(stage)));
    section.append(node('p', 'Ответов с разбором: ' + stage.turnCount + '. Оценка только по применимым критериям.'));
    const assessed = node('ul', undefined, 'practice-rubric');
    for (const [key, label] of Object.entries(rubricLabels)) {
      const count = stage.assessedDimensions[key];
      assessed.append(node('li', label + ': ' + count + ' из ' + stage.turnCount +
        (count < stage.turnCount ? ' (остальные не оценивались)' : '')));
    }
    section.append(assessed);
    if (stage.trends.length) {
      section.append(node('h3', 'Результаты по датам'));
      const trends = node('ul', undefined, 'practice-list');
      for (const trend of stage.trends) {
        const row = node('li');
        const label = [formatDate(trend.date), sample(trend)].filter(Boolean).join(' · ');
        row.append(button(label, control => openSession(trend.sessionId, control)));
        trends.append(row);
      }
      section.append(trends);
    }
    if (stage.weakTopics.length) {
      section.append(node('h3', 'Что повторить'));
      const topics = node('ul', undefined, 'practice-list');
      for (const topic of stage.weakTopics) {
        const row = node('li');
        row.append(node('strong', topic.topic), node('p',
          [sample(topic), formatDate(topic.lastPracticedAt)].filter(Boolean).join(' · '), 'practice-muted'));
        if (enabled && !testOnly) row.append(button('Повторить тему', () => {
          setFocus({ topic: topic.topic });
          if (filterGoal && goals.some(goal => goal.id === filterGoal && !goal.archivedAt)) byId('practice-goal').value = filterGoal;
          byId('practice-stage').value = stage.stage;
          byId('practice-goal').focus();
          updateStartButton();
        }));
        topics.append(row);
      }
      section.append(topics);
    }
    return section;
  }

  function renderProgress(progress) {
    const relevant = progress.stages.filter(stage => stage.turnCount > 0);
    const test = progress.testStages.filter(stage => stage.turnCount > 0);
    showText('practice-progress-note', relevant.length
      ? 'До ' + progress.sessionWindow + ' последних завершённых тренировок. Сравниваются ответы одного этапа, а не общий уровень навыка.'
      : 'Прогресс появится после первой завершённой тренировки с оценёнными ответами.');
    const root = byId('practice-progress');
    root.replaceChildren(...relevant.map(stage => progressSection(stage, false)));
    if (test.length) {
      const details = node('details');
      details.append(node('summary', 'Тестовые результаты (не учитываются в основном прогрессе)'),
        ...test.map(stage => progressSection(stage, true)));
      root.append(details);
    }
  }

  async function loadPracticeHistory(live, reset) {
    const page = await api(pagePath(sessionsPath, reset ? null : historyCursor, filterGoal));
    if (live()) renderHistory(page, reset);
  }

  async function loadPracticeResults(live) {
    const query = filterGoal ? '?goalId=' + encodeURIComponent(filterGoal) : '';
    const [page, progress] = await Promise.all([api(pagePath(sessionsPath, null, filterGoal)), api('/practice/progress' + query)]);
    if (!live()) return;
    renderHistory(page, true);
    renderProgress(progress);
  }

  function reloadPracticeResults(control) { return action(loadPracticeResults, control, reloadPracticeResults); }

  async function loadPracticeDashboard(live, preferredGoal = '', preferredStage = '') {
    const [first, selected, requested] = await Promise.all([
      api(pagePath(goalsPath)), api(selectedPath),
      preferredGoal ? api(goalPath(preferredGoal)).catch(error => {
        if (error.status !== 404) throw error;
        return null;
      }) : null,
    ]);
    if (!live()) return;
    saveGoals(first, true);
    selectedGoal = selected.goal;
    const pinned = requested?.goal || selectedGoal;
    if (pinned && !goals.some(goal => goal.id === pinned.id)) goals.unshift(pinned);
    filterGoal = '';
    renderPracticeOptions(preferredGoal);
    syncPracticeStage();
    if (preferredStage) byId('practice-stage').value = preferredStage;
    await loadPracticeResults(live);
  }

  async function openPractice(seed = null) {
    view('practice');
    notice();
    clearSession();
    byId('practice-start').reset();
    setFocus(seed);
    goals = [];
    goalCursor = historyCursor = null;
    filterGoal = '';
    renderResume(null);
    byId('practice-history').replaceChildren();
    byId('practice-progress').replaceChildren();
    byId('practice-history-empty').hidden = true;
    byId('practice-more').hidden = true;
    showText('practice-progress-note', '');
    renderPracticeOptions();
    byId('practice-title').focus();
    const load = async live => {
      status('Загружаем цели и историю…');
      await loadPracticeDashboard(live, seed?.goalId, seed?.stage);
      if (live()) status();
    };
    const retry = control => action(load, control, retry);
    await retry();
  }

  function renderFeedback(turn) {
    const result = turn.feedback;
    const row = node('li');
    const detail = node('details');
    const score = turn.score === null ? 'без общей оценки' : turn.score + '/100';
    detail.open = true;
    detail.append(node('summary', 'Вопрос ' + turn.ordinal + ' · ' + (turn.topic || 'Разбор') + ' · ' + score));
    detail.append(node('p', turn.question, 'practice-answer-text'));
    detail.append(node('p', 'Ваш ответ:', 'practice-muted'), node('p', turn.answer, 'practice-answer-text'));
    detail.append(node('p', 'Оценено критериев: ' + result.assessedDimensions + ' из 4.', 'practice-muted'));
    const rubric = node('ul', undefined, 'practice-rubric');
    for (const [key, label] of Object.entries(rubricLabels)) {
      const entry = result.rubric[key];
      const assessment = entry.score === null ? 'не оценивалось' : entry.score + '/5';
      rubric.append(node('li', label + ' — ' + assessment + '. ' + entry.reason));
    }
    detail.append(rubric, node('h3', 'Цитата из вашего ответа'), node('blockquote', '«' + result.quote + '»'));
    if (result.grounding?.startsWith('meeting-event:')) {
      detail.append(node('p', 'Для проверки использованы подтверждённые материалы разбора встречи.'));
    } else if (result.grounding?.startsWith('document-fragment:')) {
      detail.append(node('p', 'Для проверки использован фрагмент документа из привязанного контекста.'));
    }
    const improvements = node('ul', undefined, 'practice-rubric');
    for (const improvement of result.improvements) improvements.append(node('li', improvement));
    detail.append(node('h3', 'Как улучшить ответ'), improvements, node('h3', 'Пример структуры'),
      node('p', result.exampleStructure, 'practice-answer-text'), node('h3', 'Вопрос для самопроверки'), node('p', result.followUp));
    row.append(detail);
    return row;
  }

  function renderSession(result, entered = false) {
    const previous = session;
    session = result;
    renderReviewBack();
    byId('practice-dashboard').hidden = true;
    byId('practice-workspace').hidden = false;
    const active = result.state === 'active';
    if (active || activeSession?.id === result.id) renderResume(active ? result : null);
    const latest = result.turns.find(turn => turn.ordinal === result.nextTurn);
    const ready = active && latest?.state === 'question_ready';
    const failed = active && latest?.state === 'failed';
    const processing = active && (latest?.state === 'pending' || latest?.state === 'answered');
    if (draftTurn !== latest?.id || !ready) byId('practice-answer').value = '';
    draftTurn = ready ? latest.id : null;
    if (answerAttempt && result.turns.some(turn => turn.id === answerAttempt.payload.turnId && turn.answer !== null)) answerAttempt = null;

    showText('practice-session-title', result.goalSnapshot.title);
    showText('practice-session-meta', [stages[result.stage], formatDate(result.startedAt), stateLabels[result.state]].filter(Boolean).join(' · '));
    byId('practice-session-test').hidden = !result.testOnly;
    byId('practice-question').hidden = !(latest?.question && active);
    showText('practice-question', latest?.question && active
      ? 'Вопрос ' + latest.ordinal + ' из ' + result.questionCount + '. ' + latest.question : '');
    byId('practice-answer-form').hidden = !ready || !enabled;
    byId('practice-retry').hidden = !failed || !enabled;
    byId('practice-refresh').hidden = !active;
    byId('practice-end').hidden = !active;
    const exportLink = byId('practice-export');
    exportLink.hidden = result.state !== 'completed';
    if (result.state === 'completed') exportLink.href = '/cabinet/api' + sessionPath(result.id) + '/export';
    else exportLink.removeAttribute('href');

    let activity = '';
    if (failed) activity = failureLabels[latest.error] || 'Не удалось обработать запрос. Повторите обработку.';
    else if (processing) activity = latest.state === 'pending' ? 'Готовим вопрос…' : 'Готовим разбор ответа…';
    else if (result.state === 'completed') activity = 'Тренировка завершена. Ниже — разбор ваших ответов.';
    else if (result.state === 'abandoned') activity = 'Тренировка прервана. Уже готовый разбор сохранён.';
    showText('practice-working', activity);

    const feedback = result.turns.filter(turn => turn.feedback);
    byId('practice-feedback-title').hidden = feedback.length === 0;
    if (entered || !previous || previous.version !== result.version || previous.id !== result.id) {
      byId('practice-feedback').replaceChildren(...feedback.map(renderFeedback));
    }
    if (entered || (previous?.state === 'active' && !active)) byId('practice-session-title').focus();
    else if (ready && !byId('practice-answer-form').hidden &&
      !previous?.turns.some(turn => turn.id === latest.id && turn.state === 'question_ready')) byId('practice-question').focus();
    if (processing) schedulePoll();
    else { clearTimeout(pollTimer); pollTimer = 0; }
  }

  function confirmAnswerDiscard() {
    return !byId('practice-answer').value.trim() || window.confirm('Вернуться без отправки ответа?');
  }

  function reloadSession(control) {
    const id = session?.id;
    if (!id) return;
    return action(async live => {
      const result = await api(sessionPath(id));
      if (live() && session?.id === id) renderSession(result.session);
    }, control, reloadSession);
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const id = session?.id;
    const version = viewVersion;
    const accountVersion = sessionVersion;
    pollTimer = setTimeout(() => {
      pollTimer = 0;
      if (viewName !== 'practice' || viewVersion !== version || sessionVersion !== accountVersion || session?.id !== id) return;
      if (operation) schedulePoll();
      else void reloadSession();
    }, pollDelay);
  }

  function openSession(id, control) {
    const retry = nextControl => openSession(id, nextControl);
    return action(async live => {
      const result = await api(sessionPath(id));
      if (live()) renderSession(result.session, true);
    }, control, retry);
  }

  function payloadAttempt(previous, payload) {
    const fingerprint = JSON.stringify(payload);
    return previous?.fingerprint === fingerprint ? previous : {
      fingerprint, payload: { ...payload, requestId: crypto.randomUUID() },
    };
  }

  function submitStart(control) {
    if (!enabled || operation) return;
    const payload = {
      goalId: byId('practice-goal').value, stage: byId('practice-stage').value, questionCount: byId('practice-count').valueAsNumber,
    };
    if (!UUID_RE.test(payload.goalId) || !Number.isInteger(payload.questionCount) || payload.questionCount < 3 || payload.questionCount > 10) return;
    if (focus?.reviewMeetingId) payload.reviewMeetingId = focus.reviewMeetingId;
    if (focus?.topic) payload.focusTopic = focus.topic;
    startAttempt = payloadAttempt(startAttempt, payload);
    const attempt = startAttempt;
    return action(async live => {
      try {
        const result = await api(sessionsPath, 'POST', attempt.payload);
        if (!live()) return;
        startAttempt = null;
        renderSession(result.session, true);
      } catch (error) {
        if (live() && error.status === 409) {
          const page = await api(pagePath(sessionsPath));
          if (live()) {
            if (filterGoal) renderResume(page.sessions.find(item => item.state === 'active'));
            else renderHistory(page, true);
          }
        }
        throw error;
      }
    }, control, reloadPracticeResults);
  }

  function submitAnswer(control) {
    if (!enabled || operation || !session || session.state !== 'active') return;
    const turn = session.turns.find(item => item.ordinal === session.nextTurn);
    if (turn?.state !== 'question_ready') return;
    const input = byId('practice-answer');
    const answer = input.value;
    if (!answer.trim() || answer.length > 6000) { status('Введите ответ от 1 до 6000 знаков.'); return; }
    const id = session.id;
    const payload = { turnId: turn.id, answer, version: session.version };
    answerAttempt = payloadAttempt(answerAttempt, payload);
    const attempt = answerAttempt;
    return action(async live => {
      input.readOnly = true;
      try {
        const result = await api(sessionPath(id) + '/answers', 'POST', attempt.payload);
        if (!live()) return;
        answerAttempt = null;
        renderSession(result.session);
      } finally {
        if (live()) input.readOnly = false;
      }
    }, control, reloadSession);
  }

  function changeSession(control, operationName, body) {
    if (!session || session.state !== 'active') return;
    const id = session.id;
    return action(async live => {
      const result = await api(sessionPath(id) + operationName, 'POST', body);
      if (live()) renderSession(result.session);
    }, control, reloadSession);
  }

  function appendReviewTopic(row, meetingId, entry) {
    if (!enabled || !UUID_RE.test(meetingId || '') || !entry.evidence?.length || typeof entry.topic !== 'string') return;
    const topic = Array.from(entry.topic.replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, 120).join('');
    if (!topic) return;
    row.append(button('Тренировать эту тему', () => {
      if (currentMeetingId === meetingId && !byId('detail').hidden) void openPractice({ topic, reviewMeetingId: meetingId });
    }, 'secondary practice-from-review'));
  }

  byId('open-goals').onclick = () => void openGoals();
  byId('open-practice').onclick = () => void openPractice();
  byId('goals-back').onclick = () => { if (confirmGoalDiscard()) void run(runHistory); };
  byId('goals-practice').onclick = () => { if (confirmGoalDiscard()) void openPractice(); };
  byId('practice-back').onclick = () => { if (confirmAnswerDiscard()) void run(runHistory); };
  byId('practice-goals').onclick = () => { if (confirmAnswerDiscard()) void openGoals(); };
  byId('practice-review-back').onclick = event => {
    const sourceId = reviewSourceId();
    if (sourceId && confirmAnswerDiscard()) void run(() => loadDetail(sourceId), event.currentTarget);
  };
  byId('practice-resume').onclick = event => {
    if (activeSession) void openSession(activeSession.id, event.currentTarget);
  };
  byId('goal-create').onclick = control => {
    if (operation || !confirmGoalDiscard()) return;
    void action(async live => {
      const { contexts: rows } = await api('/settings/contexts');
      if (!live()) return;
      contexts = rows.map(({ id, title }) => ({ id, title }));
      showGoalEditor();
    }, control.currentTarget, reloadGoals);
  };
  byId('goal-cancel').onclick = () => {
    if (!operation && confirmGoalDiscard()) { cancelGoalEdit(); byId('goal-create').focus(); }
  };
  byId('goal-clear').onclick = event => void selectGoal(null, event.currentTarget);
  byId('goal-more').onclick = event => void action(async live => {
    if (!goalCursor) return;
    const page = await api(pagePath(goalsPath, goalCursor));
    if (!live()) return;
    saveGoals(page, false);
    renderGoals();
  }, event.currentTarget, reloadGoals);
  byId('goal-form').onsubmit = event => {
    event.preventDefault();
    const draft = goalDraft();
    if (!draft.title) { status('Введите название цели.'); return; }
    if (draft.scheduledAt) {
      const time = new Date(draft.scheduledAt);
      if (!Number.isFinite(+time)) { status('Проверьте дату встречи.'); return; }
      draft.scheduledAt = time.toISOString();
    }
    const id = editingGoal;
    void action(async live => {
      const { goal } = await api(id ? goalPath(id) : goalsPath, id ? 'PATCH' : 'POST', draft);
      if (!live()) return;
      goals = id ? goals.map(item => item.id === id ? goal : item) : [goal, ...goals];
      if (selectedGoal?.id === goal.id) selectedGoal = goal;
      cancelGoalEdit();
      renderGoals();
      byId('goal-create').focus();
      status(id ? 'Изменения сохранены.' : 'Цель создана.');
    }, event.submitter, reloadGoals);
  };
  byId('practice-goal').onchange = () => { syncPracticeStage(); updateStartButton(); };
  byId('practice-goal-more').onclick = event => void action(async live => {
    if (!goalCursor) return;
    const page = await api(pagePath(goalsPath, goalCursor));
    if (!live()) return;
    saveGoals(page, false);
    renderPracticeOptions();
  }, event.currentTarget, reloadPracticeResults);
  byId('practice-filter').onchange = event => {
    if (operation) { event.currentTarget.value = filterGoal; return; }
    filterGoal = event.currentTarget.value;
    byId('practice-history').replaceChildren();
    byId('practice-progress').replaceChildren();
    byId('practice-history-empty').hidden = true;
    byId('practice-more').hidden = true;
    showText('practice-progress-note', 'Загружаем прогресс…');
    void reloadPracticeResults();
  };
  byId('practice-more').onclick = event => void action(live => loadPracticeHistory(live, false),
    event.currentTarget, reloadPracticeResults);
  byId('practice-clear-focus').onclick = () => { setFocus(null); byId('practice-goal').focus(); };
  byId('practice-start').onsubmit = event => { event.preventDefault(); void submitStart(event.submitter); };
  byId('practice-answer-form').onsubmit = event => { event.preventDefault(); void submitAnswer(event.submitter); };
  byId('practice-refresh').onclick = event => void reloadSession(event.currentTarget);
  byId('practice-retry').onclick = event => {
    if (enabled) void changeSession(event.currentTarget, '/retry', { version: session?.version });
  };
  byId('practice-end').onclick = event => {
    if (window.confirm('Прервать тренировку? Готовые разборы сохранятся.')) void changeSession(event.currentTarget, '/end', {});
  };
  byId('practice-history-back').onclick = () => {
    if (!confirmAnswerDiscard()) return;
    view('practice');
    clearSession();
    byId('practice-title').focus();
    void reloadPracticeResults();
  };

  return {
    openCabinetGoals: openGoals, openCabinetPractice: openPractice, leaveCabinetPractice,
    resetCabinetPractice, appendCabinetPracticeTopic: appendReviewTopic,
  };
})();
`;
