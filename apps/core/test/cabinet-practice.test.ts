import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { cabinetPracticeScript } from '../src/cabinet-practice-browser.js';
import { cabinetPracticeNav, renderCabinetPractice } from '../src/cabinet-practice-page.js';

const id = '971574d4-9d58-4e8b-9a16-b3bf44732650';
const contextId = '841574d4-9d58-4e8b-9a16-b3bf44732651';
const meetingId = '831574d4-9d58-4e8b-9a16-b3bf44732651';
const sessionId = '821574d4-9d58-4e8b-9a16-b3bf44732652';
const differentSessionId = '811574d4-9d58-4e8b-9a16-b3bf44732652';
const rawTitle = '<img src=x onerror=alert(1)>';
const goal = { id, title: rawTitle, stage: 'technical', contextId, language: 'ru', archivedAt: null };
const reportedAt = '2026-11-28T13:00:00.000Z';
const history = { sessions: [], nextCursor: null };
const noProgress = { stages: [], testStages: [], sessionWindow: 20 };
const practicePath = '/practice/sessions';
const sessionPath = practicePath + '/' + sessionId;

class Element {
  children: Element[] = [];
  textContent = '';
  dataset: Record<string, string> = {};
  value = '';
  valueAsNumber = 3;
  hidden = false;
  disabled = false;
  href?: string;
  onclick?: (event: { currentTarget: Element }) => unknown;
  onsubmit?: (event: { preventDefault(): void; submitter: Element }) => unknown;
  onchange?: (event: { currentTarget: Element }) => unknown;
  get childElementCount() { return this.children.length; }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  removeAttribute(name: string) { if (name === 'href') delete this.href; }
  focus() {}
  reset() {}
}

function browser(enabled = true, override: (path: string, method: string, body: unknown) => unknown = () => undefined) {
  const markup = cabinetPracticeNav + renderCabinetPractice(enabled);
  const elements = new Map([...markup.matchAll(/ id="([^"]+)"/g)].map(([, name]) => [name!, new Element()]));
  elements.set('detail', new Element());
  const get = (name: string) => elements.get(name)!;
  get('practice').dataset.enabled = String(enabled);
  const api = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
    const result = override(path, method, body);
    if (result !== undefined) return result;
    if (path === '/account/goal') return { goal };
    if (path === '/settings/contexts') return { contexts: [{ id: contextId, title: '<b>Компания</b>' }] };
    if (path === '/goals/' + id) return { goal };
    if (path.startsWith('/goals?')) return { goals: [goal], nextCursor: null };
    if (path.startsWith(practicePath + '?')) return history;
    if (path.startsWith('/practice/progress')) return noProgress;
    throw new Error('Unexpected route: ' + path);
  });
  const timers = new Map<number, () => void>();
  let timer = 0;
  const source = `
    let viewVersion = 0;
    let sessionVersion = 0;
    let currentMeetingId = ${JSON.stringify(meetingId)};
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    function view(name) {
      viewVersion++;
      byId('detail').hidden = name !== 'detail';
      leaveCabinetPractice(name);
    }
    function signedOut() { sessionVersion++; resetCabinetPractice(); view('login'); }
    ${cabinetPracticeScript}
    ({ openCabinetGoals, openCabinetPractice, appendCabinetPracticeTopic, view, signedOut });
  `;
  const bindings = runInNewContext(source, {
    byId: get, api, notice() {}, window: { confirm: () => true }, date: new Intl.DateTimeFormat('ru'),
    document: { createElement: () => new Element() },
    Option: class extends Element { constructor(label: string, value: string) { super(); this.textContent = label; this.value = value; } },
    URLSearchParams, crypto, setTimeout: (callback: () => void) => {
      const key = ++timer;
      timers.set(key, () => { timers.delete(key); callback(); });
      return key;
    },
    clearTimeout: (key: number) => timers.delete(key),
  }) as {
    openCabinetGoals(): Promise<void>;
    openCabinetPractice(seed?: { goalId: string }): Promise<void>;
    appendCabinetPracticeTopic(row: Element, id: string, entry: object): void;
    view(name: string): void;
    signedOut(): void;
  };
  return {
    ...bindings, get, api, timers,
    click: (control: Element) => control.onclick?.({ currentTarget: control }),
    submit: (form: string, button: string) => get(form).onsubmit?.({ preventDefault() {}, submitter: get(button) }),
  };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function session(state: string, version: number, nextTurn = 1, turns: object[] = [], testOnly = false) {
  return { id: sessionId, goalSnapshot: goal, startedAt: reportedAt, state, version, nextTurn, turns,
    stage: 'technical', questionCount: 3, testOnly };
}
function question(ordinal: number, state = 'question_ready') {
  return { id: '991574d4-9d58-4e8b-9a16-b3bf4473265' + ordinal, ordinal, state, question: 'Вопрос № ' + ordinal, answer: null };
}
const feedback = {
  rubric: {
    relevance: { score: 4, reason: 'По существу' },
    structure: { score: 3, reason: 'Выделите вывод' },
    specificity: { score: 3, reason: 'Приведите пример' },
    accuracy: { score: null, reason: 'Недостаточно данных для проверки' },
  },
  quote: '<i>Я тестировал систему</i>', improvements: ['Укажите масштаб'], exampleStructure: 'Задача → действие → результат',
  followUp: 'Как вы измерили результат?', grounding: null, assessedDimensions: 3,
};

describe('цели и текстовые тренировки: кабинет', () => {
  it('serves the labelled, bounded controls and the truthful disabled view', () => {
    const enabled = renderCabinetPractice(true);
    const disabled = renderCabinetPractice(false);
    expect(enabled).toContain('id="practice-count" type="number" inputmode="numeric" min="3" max="10"');
    expect(enabled).toContain('<label for="practice-answer">');
    expect(enabled).toContain('maxlength="6000"');
    expect(disabled).toContain('data-enabled="false"');
    expect(disabled).toMatch(/id="practice-start"[^>]+ hidden>/);
    expect(disabled).toContain('Тренировки пока выключены');
    expect(cabinetPracticeScript).not.toMatch(/innerHTML|insertAdjacentHTML|localStorage|sessionStorage/);
  });

  it('creates, selects, edits, clears and archives a goal without rendering user text as markup', async () => {
    const mock = browser(true, (path, method, body) => {
      if (path === '/goals' && method === 'POST') return { goal: { ...goal, id: differentSessionId } };
      if (path === '/account/goal' && method === 'PUT') return { goal: (body as { goalId: string | null }).goalId ? goal : null };
      if (path === '/goals/' + id && method === 'PATCH') return { goal: { ...goal, title: 'Инженер' } };
      if (path === '/goals/' + id && method === 'DELETE') return { goal: { ...goal, archivedAt: reportedAt } };
    });
    await mock.openCabinetGoals();
    expect(mock.get('goal-list').children[0]?.children[0]?.textContent).toBe(rawTitle);
    mock.click(mock.get('goal-clear'));
    await flush();
    expect(mock.api).toHaveBeenCalledWith('/account/goal', 'PUT', { goalId: null });
    const actions = () => mock.get('goal-list').children.find(row => row.children[0]?.textContent === rawTitle)?.children[2];
    await mock.click(actions()!.children[0]!);
    expect(mock.api).toHaveBeenCalledWith('/account/goal', 'PUT', { goalId: id });
    await mock.click(actions()!.children[1]!);
    expect(mock.get('goal-context').value).toBe(contextId);
    mock.get('goal-title').value = 'Инженер';
    mock.submit('goal-form', 'goal-save');
    await flush();
    expect(mock.api).toHaveBeenCalledWith('/goals/' + id, 'PATCH', expect.objectContaining({ title: 'Инженер', contextId }));
    await mock.click(mock.get('goal-list').children[0]!.children[2]!.children[3]!);
    expect(mock.api).toHaveBeenCalledWith('/goals/' + id, 'DELETE');
    expect(mock.get('goal-list').children[0]!.children[1]!.textContent).toContain('В архиве');
    mock.click(mock.get('goal-create'));
    await flush();
    mock.get('goal-title').value = 'Новая цель';
    mock.submit('goal-form', 'goal-save');
    await flush();
    expect(mock.api).toHaveBeenCalledWith('/goals', 'POST', expect.objectContaining({ title: 'Новая цель' }));
  });

  it('uses a stable request id on retry, submits versioned answers and shows the completed report and export', async () => {
    let submittedStarts = 0;
    const turns: object[] = [];
    const mock = browser(true, (path, method, body) => {
      if (path === practicePath && method === 'POST') {
        submittedStarts++;
        if (submittedStarts === 1) throw Object.assign(new Error('private detail'), { status: 503 });
        return { session: session('active', 2, 1, [question(1)]) };
      }
      if (path === sessionPath + '/answers') {
        const payload = body as { answer: string; turnId: string };
        const ordinal = turns.length + 1;
        turns.push({ ...question(ordinal, 'feedback_ready'), answer: payload.answer, score: 67, feedback });
        return { session: ordinal === 3
          ? session('completed', 8, 3, turns, true)
          : session('active', 2 + 2 * ordinal, ordinal + 1, [...turns, question(ordinal + 1)]) };
      }
    });
    await mock.openCabinetPractice();
    mock.submit('practice-start', 'practice-begin');
    await flush();
    expect(mock.get('practice-status').textContent).toContain('недоступны');
    expect(mock.get('practice-status').textContent).not.toContain('private detail');
    mock.submit('practice-start', 'practice-begin');
    await flush();
    const starts = mock.api.mock.calls.filter(([path]) => path === practicePath);
    expect(starts).toHaveLength(2);
    expect(starts[0]?.[2]).toEqual(starts[1]?.[2]);
    for (let ordinal = 1; ordinal <= 3; ordinal++) {
      expect(mock.get('practice-question').textContent).toContain('Вопрос ' + ordinal + ' из 3');
      mock.get('practice-answer').value = feedback.quote;
      mock.submit('practice-answer-form', 'practice-submit');
      await flush();
      expect(mock.api).toHaveBeenCalledWith(sessionPath + '/answers', 'POST', expect.objectContaining({
        turnId: question(ordinal).id, version: ordinal * 2, answer: feedback.quote, requestId: expect.any(String),
      }));
    }
    expect(mock.get('practice-feedback').children).toHaveLength(3);
    const detail = mock.get('practice-feedback').children[0]!.children[0]!;
    expect(detail.children.some(child => child.textContent === '«' + feedback.quote + '»')).toBe(true);
    expect(detail.children.flatMap(child => child.children).map(child => child.textContent).join(' ')).toContain('не оценивалось');
    expect(mock.get('practice-session-test').hidden).toBe(false);
    expect(mock.get('practice-export').href).toBe('/cabinet/api' + sessionPath + '/export');
    expect(mock.get('practice-answer-form').hidden).toBe(true);
  });

  it('validates review seed handling, recovers a failed generation, and drops in-flight rendering on logout', async () => {
    let sendLate!: (value: object) => void;
    const mock = browser(true, (path, method) => {
      if (path === practicePath && method === 'POST') return { session: session('active', 1, 1, [{ ...question(1, 'failed'), error: 'invalid_feedback' }]) };
      if (path === sessionPath + '/retry') return { session: session('active', 2, 1, [question(1, 'pending')]) };
      if (path === sessionPath) return new Promise(resolve => { sendLate = resolve; });
    });
    const review = new Element();
    mock.view('detail');
    mock.appendCabinetPracticeTopic(review, meetingId, { topic: 'Недостаточно    примеров', evidence: [{ eventId: id }] });
    mock.appendCabinetPracticeTopic(review, meetingId, { topic: 'Без источника', evidence: [] });
    expect(review.children).toHaveLength(1);
    mock.click(review.children[0]!);
    await flush();
    expect(mock.get('practice-focus').textContent).toContain('Недостаточно примеров');
    mock.submit('practice-start', 'practice-begin');
    await flush();
    expect(mock.api).toHaveBeenCalledWith(practicePath, 'POST', expect.objectContaining({ reviewMeetingId: meetingId, focusTopic: 'Недостаточно примеров' }));
    expect(mock.get('practice-retry').hidden).toBe(false);
    mock.click(mock.get('practice-retry'));
    await flush();
    expect(mock.api).toHaveBeenCalledWith(sessionPath + '/retry', 'POST', { version: 1 });
    expect(mock.timers.size).toBe(1);
    for (const poll of [...mock.timers.values()]) poll();
    await flush();
    mock.signedOut();
    sendLate({ session: session('active', 3, 1, [question(1)]) });
    await flush();
    expect(mock.get('practice-workspace').hidden).toBe(true);
    expect(mock.get('practice-session-title').textContent).toBe('');
    expect(mock.get('practice-focus').textContent).toBe('');
    expect(mock.timers.size).toBe(0);
  });

  it('pages saved history and reports dated weak topics without offering model actions when disabled', async () => {
    const listed = session('completed', 8, 3, []);
    const mock = browser(false, path => {
      if (path === practicePath + '?limit=20') return { sessions: [listed], nextCursor: 'bookmark' };
      if (path === practicePath + '?limit=20&cursor=bookmark') {
        return { sessions: [{ ...listed, id: differentSessionId }], nextCursor: null };
      }
      if (path === '/practice/progress') return {
        sessionWindow: 20, testStages: [], stages: [{
          stage: 'technical', sampleSize: 1, turnCount: 1, averageScore: 55,
          assessedDimensions: { relevance: 1, structure: 1, specificity: 1, accuracy: 0 },
          trends: [{ sessionId, date: reportedAt, sampleSize: 1, averageScore: 55 }],
          weakTopics: [{ topic: 'Метрики', lastPracticedAt: reportedAt, sampleSize: 1, averageScore: 55 }],
        }],
      };
    });
    await mock.openCabinetPractice();
    expect(mock.get('practice-begin').disabled).toBe(true);
    mock.submit('practice-start', 'practice-begin');
    mock.click(mock.get('practice-more'));
    await flush();
    expect(mock.get('practice-more').hidden).toBe(true);
    expect(mock.get('practice-history').children).toHaveLength(2);
    const progressSection = mock.get('practice-progress').children[0]!;
    expect(progressSection.children[0]?.textContent).toContain('оценено ответов: 1');
    const weakTopic = progressSection.children.at(-1)?.children[0];
    expect(weakTopic?.children[0]?.textContent).toBe('Метрики');
    expect(weakTopic?.children[1]?.textContent).toContain('28.11.2026');
    expect(weakTopic?.children).toHaveLength(2);
    expect(mock.api).not.toHaveBeenCalledWith(practicePath, 'POST', expect.anything());
  });
});
