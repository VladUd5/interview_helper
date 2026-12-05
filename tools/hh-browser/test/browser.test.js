import assert from 'node:assert/strict';
import test from 'node:test';
import { campaignFromRecommendations, createBrowserAdapter, createLedger } from '../browser.js';
import { runCampaign } from '../campaign.js';

const vacancy = {
  id: '12',
  url: 'https://hh.ru/vacancy/12',
  company: 'Пример',
  title: 'Инженер',
};
const resumeUrl = 'https://hh.ru/resume/testResume';
const form = 'https://hh.ru/applicant/vacancy_response?vacancyId=12';
const { campaign } = campaignFromRecommendations(resumeUrl, [vacancy]);

function browser() {
  let location = 'https://hh.ru/';
  const requests = [];
  const storage = {};
  const history = [];
  const extension = {
    tabs: {
      async update(id, { url, active }) {
        assert.equal(id, 1);
        if (active) return;
        location = url;
        history.push(url);
      },
      async get() { return { url: location, status: 'complete' }; },
    },
    scripting: {
      async executeScript({ target, func, args: [request] }) {
        assert.equal(target.tabId, 1);
        assert.equal(func.name, 'inspectHhPage');
        requests.push({ ...request, location });
        if (request.kind === 'submit') assert.equal(storage['reservation:12'], true);
        return [{ result: this.respond(request) }];
      },
      respond(request) {
        switch (request.kind) {
          case 'resumes': return { status: 'ready', value: [{ id: 'testResume', title: 'Инженер', resumeUrl }] };
          case 'recommendations':
          case 'search': return { status: 'ready', value: [vacancy] };
          default: return { status: 'ready' };
        }
      },
    },
  };
  return {
    extension, history, requests,
    adapter: createBrowserAdapter(1, extension),
    ledger: createLedger({
      async get(key) { return Object.hasOwn(storage, key) ? { [key]: storage[key] } : {}; },
      async set(changes) { Object.assign(storage, changes); },
    }),
  };
}

test('выбранное резюме открывает его подборку, не форму отклика', async () => {
  const { adapter, history, requests } = browser();
  const { signal } = new AbortController();
  const [profile] = await adapter.resumes(signal);
  assert.deepEqual(await adapter.recommendations(profile.id, signal), [vacancy]);
  assert.deepEqual(history, ['https://hh.ru/applicant/resumes', 'https://hh.ru/search/vacancy?resume=testResume']);
  assert.deepEqual(requests.map(({ kind }) => kind), ['resumes', 'recommendations']);
});

test('поиск принимает готовую страницу после медленной загрузки HH', async (t) => {
  const { adapter, requests } = browser();
  let call = 0;
  t.mock.method(performance, 'now', () => (call++ === 0 ? 0 : 15_000));
  const { signal } = new AbortController();
  assert.deepEqual(await adapter.search(vacancy.title, signal), [vacancy]);
  assert.deepEqual(requests.map(({ kind }) => kind), ['search']);
});

test('форма отправляется один раз после записи брони, потеря подтверждения не повторяется', async () => {
  const { adapter, ledger, extension, requests } = browser();
  const before = extension.scripting.respond;
  extension.scripting.respond = (request) => request.kind === 'receipt' ? { status: 'blocked' } : before(request);
  const letter = 'Здравствуйте!\nМоё сопроводительное письмо.';
  const settings = { campaign: { ...campaign, letter }, adapter, ledger, mode: 'submit', signal: new AbortController().signal };
  const result = await runCampaign(settings);
  assert.equal(result.reason, 'unknown');
  assert.equal(result.submitted, 0);
  assert.equal(await ledger.has(vacancy.id), true);
  assert.equal((await runCampaign(settings)).submitted, 0);
  assert.equal(requests.filter(({ kind }) => kind === 'submit').length, 1);
  const dispatch = requests.find(({ kind }) => kind === 'submit');
  assert.equal(dispatch.location, form);
  assert.equal(dispatch.resumeId, 'testResume');
  assert.equal(dispatch.letter, letter);
});

test('новая форма с заполненным письмом остаётся открытой без отправки и брони', async () => {
  const { adapter, ledger, requests, extension, history } = browser();
  const before = extension.scripting.respond;
  let active = false;
  const update = extension.tabs.update;
  extension.tabs.update = (id, options) => {
    if (options.active) active = true;
    return update(id, options);
  };
  extension.scripting.respond = (request) => {
    if (request.kind === 'open-letter') return { status: 'loading' };
    if (request.kind === 'prepare') return request.letterOpened
      ? { status: 'review', letterFilled: true } : { status: 'letter-editor' };
    return before(request);
  };
  const result = await runCampaign({
    campaign: { ...campaign, letter: 'Письмо' }, adapter, ledger, mode: 'submit',
    signal: new AbortController().signal,
  });
  assert.deepEqual(result, { matched: 1, submitted: 0, reason: 'review-letter' });
  assert.equal(active, true);
  assert.equal(await ledger.has(vacancy.id), false);
  assert.deepEqual(requests.map(({ kind }) => kind), ['search', 'prepare', 'open-letter', 'prepare']);
  assert.deepEqual(history.slice(1), [form], 'navigate directly to the form without inspecting the vacancy page');
});

test('для формы с виджетом проверяет название по ID в профиле и переносит его в отправку', async () => {
  const { adapter, ledger, extension, requests } = browser();
  const before = extension.scripting.respond;
  extension.scripting.respond = (request) => {
    if (request.kind === 'prepare') return { status: request.resumeTitle === 'Инженер' ? 'ready' : 'verify-resume' };
    return before(request);
  };
  const result = await runCampaign({ campaign, adapter, ledger, mode: 'submit',
    signal: new AbortController().signal });
  assert.equal(result.submitted, 1);
  assert.deepEqual(requests.map(({ kind }) => kind), ['search', 'prepare', 'resumes', 'prepare', 'submit', 'receipt']);
  const dispatch = requests.find(({ kind }) => kind === 'submit');
  assert.equal(dispatch.resumeId, 'testResume');
  assert.equal(dispatch.resumeTitle, 'Инженер');
});

test('предпросмотр не трогает форму и не резервирует вакансию', async () => {
  const { adapter, ledger, history } = browser();
  const settings = { campaign, adapter, ledger, mode: 'preview', signal: new AbortController().signal };
  const result = await runCampaign(settings);
  assert.equal(result.matched, 1);
  assert.equal(result.submitted, 0);
  assert.equal(await ledger.has(vacancy.id), false);
  assert.deepEqual(history, ['https://hh.ru/search/vacancy?text=' + encodeURIComponent('Инженер')]);
});

test('требования HH не резервируют вакансию и не останавливают обработку следующей', async () => {
  const { adapter, ledger, extension, requests } = browser();
  const next = { ...vacancy, id: '13', url: 'https://hh.ru/vacancy/13' };
  const third = { ...vacancy, id: '14', url: 'https://hh.ru/vacancy/14' };
  const before = extension.scripting.respond;
  extension.scripting.respond = (request) => {
    if (request.kind === 'search') return { status: 'ready', value: [vacancy, next, third] };
    if (request.kind === 'prepare') return { status: {
      12: 'questions-required', 13: 'skip', 14: 'questions-required',
    }[request.vacancy.id] };
    return before(request);
  };
  const reports = [];
  const result = await runCampaign({ campaign, adapter, ledger, mode: 'submit',
    signal: new AbortController().signal,
    onProgress: ({ status }) => reports.push(status) });
  assert.deepEqual(result, { matched: 3, submitted: 0, reason: 'finished' });
  assert.deepEqual(reports, [
    'match', 'questions-required', 'match', 'form-unrecognized', 'match', 'questions-required',
  ]);
  assert.equal(await ledger.has(vacancy.id), false);
  assert.equal(await ledger.has(next.id), false);
  assert.equal(requests.some(({ kind }) => kind === 'submit'), false);
});
