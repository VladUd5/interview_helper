import { describe, expect, it, vi } from 'vitest';
import type { TextModel } from '@ia/shared';
import { generate } from '../src/engine/generation.js';
import { BenchmarkBudget, liveLimits } from '../src/providers/benchmark-budget.js';
import { percentiles, termRecall, wordErrorRate, fixtures, speechSeconds } from '../src/model-benchmark.js';
import { discoverModels } from '../src/providers/model-discovery.js';
import { FakeText } from '../src/providers/text-fake.js';

describe('model measurements', () => {
  it('separates missing metrics and exploratory percentiles', async () => {
    expect(percentiles([])).toEqual({ n: 0, p50: null, p95: null, exploratory: true });
    expect(percentiles([40, 60, 20, 80])).toEqual({ n: 4, p50: 40, p95: 80, exploratory: true });
    expect(wordErrorRate('один два три', 'один три')).toBeCloseTo(1 / 3);
    expect(termRecall(['race condition', 'mutex'], 'Race conditions are not a mutex.')).toBe(0.5);
    const examples = await fixtures(31);
    expect(new Set(examples.map((r) => r.language))).toEqual(new Set(['ru', 'en', 'mixed']));
    expect(examples.every((r) => r.pcm.length % 2 === 0 && speechSeconds(r.pcm) >= 5)).toBe(true);
  });

  it('reserves concurrent requests up front and refuses unresolved pricing and unapproved live runs', () => {
    const budget = new BenchmarkBudget({ rub: 10, requests: 3, audioSeconds: 2 });
    expect(() => liveLimits({})).toThrow('not enabled');
    expect(() => budget.reserve({ rub: 0, requests: 1, audioSeconds: 0 })).toThrow('pricing');
    const first = budget.reserve({ rub: 6, requests: 1, audioSeconds: 1 });
    expect(() => budget.reserve({ rub: 6, requests: 1, audioSeconds: 1 })).toThrow('exhausted');
    first.finish(3);
    budget.reserve({ rub: 6, requests: 1, audioSeconds: 1 }).finish();
    expect(budget.summary()).toMatchObject({ rub: 9, reservedRub: 12, requests: 2, audioSeconds: 2, estimatedRub: 6, reportedRub: 3 });
    expect(() => budget.reserve({ rub: 0.1, requests: 1, audioSeconds: 0.1 })).toThrow('exhausted');
  });

  it('inventories only curated identities offline with zero provider transport', async () => {
    const r = await discoverModels({ PROVIDER_POLZA_KEY: 'fixture-not-a-live-key', PROVIDER_POLZA_URL: 'invalid' }, true);
    expect(r.referenceCoverage).toEqual({ total: 24, withExactMapping: 23, listedWithCapability: 0 });
    expect(r.providers.polza).toEqual({ status: 'offline', apiRttMs: null });
    expect(r.text.find((item) => item.identity === 'qwen3.7-plus')?.missing).toBeTruthy();
  });
});

const profile = (name: string): TextModel =>
  ({ key: name, model: name, provider: 'fake', reasoning: 'off', firstTokenDeadlineMs: 20_000 });

describe('absolute first-visible-content deadline', () => {
  it('cancels the first call before failover and does not extend the hard deadline', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeText();
      fake.behaviors['*'] = { hang: true };
      const events: string[] = [];
      const pending = generate({
        choice: { primary: profile('first'), fallbacks: [profile('next'), profile('next')] },
        body: { system: '', messages: [] }, providers: () => fake,
        signal: new AbortController().signal, raceOnDeadline: true, budget: { softMs: 100, hardMs: 230 },
        hooks: { onRequest(m) { events.push(m.key); }, onFirst() {}, onDelta() {} },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual(['first', 'next']);
      expect(fake.calls[0]?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(130);
      expect(await pending).toMatchObject({ outcome: 'failed' });
      expect(fake.calls.every((call) => call.aborted)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('never concatenates a fallback after visible content', async () => {
    const fake = new FakeText();
    fake.behaviors['first'] = { text: 'first content', failAfterChars: 5 };
    const pieces: string[] = [];
    const result = await generate({
      choice: { primary: profile('first'), fallbacks: [profile('next'), profile('third')] },
      body: { system: '', messages: [] }, providers: () => fake,
      signal: new AbortController().signal, raceOnDeadline: false, budget: { softMs: 1500, hardMs: 5000 },
      hooks: { onRequest() {}, onFirst() {}, onDelta(text) { pieces.push(text); } },
    });
    expect(result).toMatchObject({ outcome: 'cut', model: 'first', fallbackIndex: 0 });
    expect(pieces.join('')).toBe('first');
    expect(fake.calls.map((call) => call.model)).toEqual(['first']);
  });
});
