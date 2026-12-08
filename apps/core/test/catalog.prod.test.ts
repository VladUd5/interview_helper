import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCatalog } from '../src/catalog.js';

describe('config/catalog.yaml', () => {
  it('проходит настоящий загрузчик каталога', () => {
    const file = parseCatalog(readFileSync('config/catalog.yaml', 'utf8'));
    expect(file.models.filter((m) => m.kind === 'speech')).toHaveLength(1);
    const text = file.models.filter((m) => m.kind === 'text');
    expect(text.length).toBeGreaterThanOrEqual(6); expect(text.length).toBeLessThanOrEqual(8);
    const vision = file.models.filter((m) => m.kind === 'vision');
    expect(vision.length).toBeGreaterThanOrEqual(2); expect(vision.length).toBeLessThanOrEqual(3);
    const vendor = (key: string): string => file.models.find((m) => m.key === key)!.model.split('/')[0]!;
    for (const m of [...text, ...vision]) {
      expect(m.provider).toBe('openrouter');
      for (const f of m.fallbacks!) expect(vendor(f)).not.toBe(vendor(m.key));
    }
  });
});

describe('config/catalog.beta-getapi.yaml', () => {
  it('keeps speech unchanged and provides the same working models for text and screenshots', () => {
    const file = parseCatalog(readFileSync('config/catalog.beta-getapi.yaml', 'utf8'));
    expect(file.defaults).toEqual({
      speech: 'deepgram-nova-3', text: 'getapi-claude-sonnet-55',
      vision: 'getapi-vision-claude-sonnet-55', fast: 'getapi-claude-sonnet-55',
    });
    expect(file.models.filter(model => model.kind === 'speech')).toEqual([
      expect.objectContaining({ key: 'deepgram-nova-3', provider: 'deepgram', model: 'nova-3' }),
    ]);
    for (const kind of ['text', 'vision']) {
      const models = file.models.filter(model => model.kind === kind);
      expect(models.map(model => model.model).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6-luna']);
      expect(models.every(model => model.provider === 'getapi')).toBe(true);
    }
  });
});

describe('config/catalog.nexara.yaml', () => {
  it('оставляет отдельный opt-in target с Nexara и capabilities, не меняя beta', () => {
    const file = parseCatalog(readFileSync('config/catalog.nexara.yaml', 'utf8'));
    expect(file.defaults.speech).toBe('nexara-realtime');
    expect(file.models.filter(model => model.kind === 'speech')).toEqual([
      expect.objectContaining({
        key: 'nexara-realtime', provider: 'nexara', model: 'nexara-realtime',
        features: expect.arrayContaining(['realtime', 'two-lanes', 'fixed-delay-80ms']),
      }),
    ]);
    expect(file.models.filter(model => model.provider === 'polza')).toEqual([
      expect.objectContaining({ key: 'polza-claude-sonnet-55', enabled: false, model: 'anthropic/claude-sonnet-5.5' }),
      expect.objectContaining({ key: 'polza-vision-claude-sonnet-55', kind: 'vision', enabled: false,
        model: 'anthropic/claude-sonnet-5.5', features: expect.arrayContaining(['vision']) }),
    ]);
    expect(parseCatalog(readFileSync('config/catalog.beta-getapi.yaml', 'utf8')).defaults.speech)
      .toBe('deepgram-nova-3');
  });
});
