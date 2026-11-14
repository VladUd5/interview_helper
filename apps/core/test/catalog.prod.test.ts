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
