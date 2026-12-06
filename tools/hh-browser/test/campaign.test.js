import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesCampaign, parseCampaign, runCampaign } from '../campaign.js';

function input(overrides = {}) {
  return { version: 1, companies: ['Acme'], vacancyTerms: ['Engineer'],
    resumeUrl: 'https://hh.ru/resume/abc123', letter: 'My letter', limit: 2, ...overrides };
}

function vacancy(id, overrides = {}) {
  return { id, title: 'Software Engineer', company: 'Acme',
    url: `https://hh.ru/vacancy/${id}`, ...overrides };
}

function harness(overrides = {}) {
  const reservations = new Set();
  const calls = [];
  const progress = [];
  const ledger = {
    has: async (id) => reservations.has(id),
    reserve: async (id) => {
      calls.push(`reserve ${id}`);
      if (reservations.has(id)) return false;
      reservations.add(id);
      return true;
    },
  };
  const adapter = {
    search: async (term) => { calls.push(`search ${term}`); return [vacancy('1'), vacancy('2'), vacancy('3')]; },
    prepare: async (item) => { calls.push(`prepare ${item.id}`); return 'ready'; },
    submit: async (item) => { calls.push(`submit ${item.id}`); return 'submitted'; },
    ...overrides,
  };
  const args = { campaign: input(), adapter, ledger, mode: 'submit', onProgress: (item) => progress.push(item) };
  return { args, reservations, calls, progress };
}

test('parseCampaign normalizes bounded lists, clones input, and preserves the actual letter', () => {
  const source = input({ companies: ['  ACME\tCorp ', 'acme corp', 'Cafe\u0301'],
    vacancyTerms: [' Software  Engineer ', 'software engineer'], letter: ' \n' });
  const parsed = parseCampaign(source);
  assert.deepEqual(parsed, input({ companies: ['ACME Corp', 'Café'], vacancyTerms: ['Software Engineer'], letter: ' \n' }));
  parsed.companies.push('Other');
  assert.equal(source.companies.length, 3);
  assert.equal(parseCampaign(input({ letter: '' })).letter, '');
  assert.equal(parseCampaign(input({ letter: 'a'.repeat(4000), limit: 20 })).letter.length, 4000);
  assert.equal(parseCampaign(input({ companies: ['a'.repeat(120)] })).companies[0].length, 120);
});

test('parseCampaign rejects malformed shapes, unknown fields, and bounds without echoing values', () => {
  const invalid = [null, [], 'secret', {}, input({ version: 2 }), input({ extra: 'secret' }),
    input({ companies: [] }), input({ companies: Array(21).fill('Acme') }),
    input({ companies: ['  '] }), input({ companies: [2] }), input({ companies: ['a'.repeat(121)] }),
    input({ vacancyTerms: [] }), input({ vacancyTerms: ['a'.repeat(121)] }),
    input({ letter: 'secret'.repeat(1000) }), input({ letter: null }),
    ...[0, 21, 1.5, '2', NaN, Infinity].map((limit) => input({ limit }))];
  for (const value of invalid) {
    assert.throws(() => parseCampaign(value), (error) => error instanceof TypeError && !error.message.includes('secret'));
  }
});

test('parseCampaign allows only exact canonical hh.ru HTTPS resume URLs', () => {
  const invalid = ['http://hh.ru/resume/a', 'https://evil.hh.ru/resume/a', 'https://hh.ru.evil/resume/a',
    'https://user@hh.ru/resume/a', 'https://hh.ru:443/resume/a', 'https://hh.ru/resume/a?',
    'https://hh.ru/resume/a#', 'https://hh.ru/resume/a/', 'https://hh.ru/resume/',
    'https://hh.ru/resume/a-b', 'https://hh.ru/x/../resume/a', 'https://hh.ru/resume/%61',
    `https://hh.ru/resume/${'a'.repeat(129)}`, 'https://HH.RU/resume/a', 'https://hh.ru\\resume\\a',
    'https://hh.ru/resume/a\n', 'https://hh.ru/resume/a\r'];
  for (const resumeUrl of invalid) assert.throws(() => parseCampaign(input({ resumeUrl })), TypeError);
});

test('matchesCampaign requires exact normalized employer, title phrase, and a canonical matching numeric vacancy ID', () => {
  const campaign = parseCampaign(input({ companies: ['Acme Corp'], vacancyTerms: ['software engineer', 'developer'] }));
  assert.equal(matchesCampaign(campaign, vacancy('12', { company: ' ACME\t CORP ', title: 'Senior Software  Engineer' })), true);
  assert.equal(matchesCampaign(campaign, vacancy('12', { company: 'Acme Corp', title: 'Developer' })), true);
  for (const item of [null, {}, vacancy('12'), vacancy('12', { company: 'Acme Corp subsidiary' }),
    vacancy('12', { company: 'Acme Corp', title: 'Designer' }), vacancy('x'), vacancy('12\n', { company: 'Acme Corp' }),
    ...['https://hh.ru/vacancy/13', 'https://hh.ru/vacancy/12?', 'https://hh.ru/vacancy/12#',
      'https://hh.ru:443/vacancy/12', 'https://user@hh.ru/vacancy/12', 'https://evil.hh.ru/vacancy/12',
      'http://hh.ru/vacancy/12', 'https://hh.ru/vacancy/012', 'https://hh.ru/x/../vacancy/12']
      .map((url) => vacancy('12', { company: 'Acme Corp', url }))]) {
    assert.equal(matchesCampaign(campaign, item), false);
  }
});

test('preview deduplicates terms and vacancies, filters nonmatches, and has no preparation or writes', async () => {
  const h = harness({ search: async (term) => {
    h.calls.push(`search ${term}`);
    return [vacancy('1'), vacancy('1'), vacancy('2'), vacancy('3'), vacancy('4', { company: 'Other' }), vacancy('bad')];
  } });
  h.args.campaign = input({ vacancyTerms: ['Engineer', 'engineer', 'Software'], limit: 1 });
  h.args.mode = 'preview';
  assert.deepEqual(await runCampaign(h.args), { matched: 3, submitted: 0, reason: 'finished' });
  assert.deepEqual(h.calls, ['search Engineer', 'search Software']);
  assert.equal(h.reservations.size, 0);
  assert.deepEqual(h.progress.map(({ id, status }) => [id, status]), [['1', 'match'], ['2', 'match'], ['3', 'match']]);
  assert.deepEqual(Object.keys(h.progress[0]).sort(), ['company', 'id', 'status', 'title']);
});

test('submit reserves before each submission and stops immediately at the submission limit', async () => {
  const h = harness();
  assert.deepEqual(await runCampaign(h.args), { matched: 2, submitted: 2, reason: 'limit' });
  assert.deepEqual(h.calls, ['search Engineer', 'prepare 1', 'reserve 1', 'submit 1', 'prepare 2', 'reserve 2', 'submit 2']);
  assert.deepEqual([...h.reservations], ['1', '2']);
  assert.deepEqual(h.progress.map(({ status }) => status), ['match', 'submitted', 'match', 'submitted']);
});

test('skips existing reservations and preparation skips without consuming the limit', async () => {
  const h = harness({ prepare: async () => 'skip' });
  h.reservations.add('1');
  assert.deepEqual(await runCampaign(h.args), { matched: 3, submitted: 0, reason: 'finished' });
  assert.deepEqual([...h.reservations], ['1']);
  assert.deepEqual(h.progress.map(({ status }) => status),
    ['reserved', 'match', 'form-unrecognized', 'match', 'form-unrecognized']);
});

test('blocked preparation or thrown preparation stops before reservation or submission', async () => {
  for (const prepare of [async () => 'blocked', async () => { throw new Error('private data'); }, async () => 'unexpected']) {
    const h = harness({ prepare });
    assert.deepEqual(await runCampaign(h.args), { matched: 1, submitted: 0, reason: 'blocked' });
    assert.equal(h.reservations.size, 0);
    assert.equal(h.progress.at(-1).status, 'blocked');
  }
});

test('submit unknown, failure, invalid response, or cancellation stops and retains reservation across retries', async () => {
  for (const outcome of ['unknown', 'failure', 'invalid', 'abort']) {
    const controller = new AbortController();
    const h = harness({ submit: async () => {
      if (outcome === 'failure') throw new Error('secret');
      if (outcome === 'abort') { controller.abort(); return 'submitted'; }
      return outcome;
    } });
    h.args.signal = controller.signal;
    assert.deepEqual(await runCampaign(h.args), { matched: 1, submitted: 0, reason: 'unknown' });
    assert.deepEqual([...h.reservations], ['1']);
    assert.equal(h.progress.at(-1).status, 'unknown');
    h.args.signal = new AbortController().signal;
    h.args.adapter.search = async () => [vacancy('1')];
    h.args.adapter.submit = async () => assert.fail('reserved submission must never be retried');
    assert.deepEqual(await runCampaign(h.args), { matched: 1, submitted: 0, reason: 'finished' });
  }
});

test('cancellation before search or after search/prepare causes no reservation or submit', async () => {
  for (const phase of ['before', 'search', 'prepare']) {
    const controller = new AbortController();
    const h = harness({
      search: async () => { if (phase === 'search') controller.abort(); return [vacancy('1')]; },
      prepare: async () => { controller.abort(); return 'ready'; },
      submit: async () => assert.fail('must not submit'),
    });
    if (phase === 'before') controller.abort();
    h.args.signal = controller.signal;
    assert.equal((await runCampaign(h.args)).reason, 'cancelled');
    assert.equal(h.reservations.size, 0);
  }
});

test('cancellation after reservation preserves it and does not call submit', async () => {
  const controller = new AbortController();
  const h = harness({ submit: async () => assert.fail('must not submit') });
  const reserve = h.args.ledger.reserve;
  h.args.ledger.reserve = async (id) => { const accepted = await reserve(id); controller.abort(); return accepted; };
  h.args.signal = controller.signal;
  assert.deepEqual(await runCampaign(h.args), { matched: 1, submitted: 0, reason: 'cancelled' });
  assert.deepEqual([...h.reservations], ['1']);
});

test('atomic ledger refusal prevents duplicate submissions even when has returned false', async () => {
  const h = harness();
  h.args.ledger.has = async () => false;
  h.args.ledger.reserve = async () => false;
  assert.deepEqual(await runCampaign(h.args), { matched: 3, submitted: 0, reason: 'finished' });
  assert.equal(h.calls.some((call) => call.startsWith('submit')), false);
  assert.equal(h.progress.filter(({ status }) => status === 'reserved').length, 3);
});

test('search and ledger errors fail closed; invalid mode is rejected before any interaction', async () => {
  const searchError = harness({ search: async () => { throw new Error('private'); } });
  assert.deepEqual(await runCampaign(searchError.args), { matched: 0, submitted: 0, reason: 'blocked' });
  for (const method of ['has', 'reserve']) {
    const h = harness();
    h.args.ledger[method] = async () => { throw new Error('private'); };
    assert.equal((await runCampaign(h.args)).reason, 'blocked');
    assert.equal(h.calls.some((call) => call.startsWith('submit')), false);
  }
  const h = harness();
  h.args.mode = 'invalid';
  await assert.rejects(runCampaign(h.args), TypeError);
  assert.deepEqual(h.calls, []);
});

test('observer errors do not change the submitted outcome or cause a retry', async () => {
  const h = harness();
  h.args.onProgress = async () => { throw new Error('observer failure'); };
  assert.deepEqual(await runCampaign(h.args), { matched: 2, submitted: 2, reason: 'limit' });
});

test('two concurrent campaigns share an atomic reservation and only one can submit a vacancy', async () => {
  const h = harness({ search: async () => [vacancy('1')] });
  const results = await Promise.all([runCampaign(h.args), runCampaign(h.args)]);
  assert.equal(results.reduce((sum, item) => sum + item.submitted, 0), 1);
  assert.equal(h.calls.filter((call) => call === 'submit 1').length, 1);
  assert.deepEqual([...h.reservations], ['1']);
});

test('a storage failure after writing a reservation cannot cause a later retry', async () => {
  const h = harness({ search: async () => [vacancy('1')] });
  const reserve = h.args.ledger.reserve;
  h.args.ledger.reserve = async (id) => { await reserve(id); throw new Error('write acknowledgement lost'); };
  assert.equal((await runCampaign(h.args)).reason, 'blocked');
  assert.deepEqual([...h.reservations], ['1']);
  h.args.ledger.reserve = reserve;
  assert.deepEqual(await runCampaign(h.args), { matched: 1, submitted: 0, reason: 'finished' });
  assert.equal(h.calls.some((call) => call.startsWith('submit')), false);
});

test('an abort from match reporting prevents preparation; adapters receive the same signal', async () => {
  const controller = new AbortController();
  const h = harness({
    search: async (term, signal) => { assert.equal(signal, controller.signal); return [vacancy('1')]; },
    prepare: async () => assert.fail('must not prepare after cancellation'),
  });
  h.args.signal = controller.signal;
  h.args.onProgress = () => controller.abort();
  assert.equal((await runCampaign(h.args)).reason, 'cancelled');
  assert.equal(h.reservations.size, 0);
});

test('unexpected storage responses and non-array searches fail closed', async () => {
  const h = harness({ search: async () => null });
  assert.deepEqual(await runCampaign(h.args), { matched: 0, submitted: 0, reason: 'blocked' });
  for (const method of ['has', 'reserve']) {
    const h = harness();
    h.args.ledger[method] = async () => undefined;
    assert.equal((await runCampaign(h.args)).reason, 'blocked');
    assert.equal(h.calls.some((call) => call.startsWith('submit')), false);
  }
});

test('manual preview limits selectable unique vacancies without preparing or submitting', async () => {
  const h = harness({
    search: async () => [vacancy('1'), vacancy('2'), vacancy('2'),
      vacancy('3', { url: 'https://outside.invalid/vacancy/3' }), vacancy('4'), vacancy('5')],
    prepare: async () => assert.fail('manual preview must not open an application form'),
    submit: async () => assert.fail('manual preview must not submit'),
  });
  h.reservations.add('1');
  const result = await runCampaign({ ...h.args, mode: 'manual-preview' });
  assert.deepEqual(result, { matched: 3, submitted: 0, reason: 'preview-limit' });
  assert.deepEqual(h.progress.map(({ id, status }) => [id, status]), [['1', 'reserved'], ['2', 'match'], ['4', 'match']]);
  assert.deepEqual([...h.reservations], ['1']);
});
