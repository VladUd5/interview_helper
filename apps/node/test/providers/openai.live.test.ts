import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { OpenAiText } from '../../src/providers/text-openai.js';

const live = Boolean(process.env.PROVIDER_OPENROUTER_KEY);
const defaultTextModel = process.env.LIVE_TEXT_MODEL || 'openai/gpt-6-luna';

describe('OpenAI-compatible text live', () => {
  it.skipIf(!live)('живой агрегатор: модель по умолчанию отвечает, первые слова быстрее 5 с', async () => {
    const provider = new OpenAiText({
      baseUrl: process.env.PROVIDER_OPENROUTER_URL || 'https://openrouter.ai/api/v1', apiKey: process.env.PROVIDER_OPENROUTER_KEY!, log: pino({ level: 'silent' }),
    });
    const t0 = Date.now(); let first = 0; let text = '';
    const req = { model: defaultTextModel, reasoning: 'off' as const, system: 'Отвечай кратко.', messages: [{ role: 'user' as const, parts: [{ type: 'text' as const, text: 'Скажи «да».' }] }], signal: AbortSignal.timeout(30_000) };
    for await (const e of provider.stream(req)) if (e.type === 'delta') { first ||= Date.now() - t0; text += e.text; }
    await provider.close();
    expect(text.length).toBeGreaterThan(0); expect(first).toBeLessThan(5000);
  }, 40_000);
});
