import { describe, expect, it, vi } from 'vitest';
import { runFailoverCheck } from '../src/failover-live-check.js';

function makeSpeechPcm(durationMs: number): Buffer {
  const samples = Math.floor((16_000 * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  // 440 Hz sine wave above OpenRouterSpeech VAD threshold
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 12_000);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

describe('failover-live-check harness', () => {
  it('switches from exhausted NexaraSpeech (402) to OpenRouterSpeech and returns transcript + timings', async () => {
    const pcm = makeSpeechPcm(600);
    const fetchImpl = vi.fn(async () => new Response(
      JSON.stringify({
        choices: [
          { message: { content: 'Привет, это проверка резервного распознавания.' } },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

    const result = await runFailoverCheck({
      pcm,
      openRouterApiKey: 'sk-or-mock-key',
      openRouterBaseUrl: 'https://openrouter.test/api/v1',
      openRouterModel: 'google/gemini-2.5-flash',
      fetchImpl,
      chunkDelayMs: 0,
      trailingSilenceMs: 200,
      silenceFlushMs: 50,
      timeoutMs: 10_000,
    });

    expect(result.failoverTriggered).toBe(true);
    expect(result.failoverMs).not.toBeNull();
    expect(result.failoverMs!).toBeGreaterThanOrEqual(0);
    expect(result.totalMs).toBeGreaterThanOrEqual(result.failoverMs!);
    expect(result.model).toBe('google/gemini-2.5-flash');
    expect(result.combinedText).toBe('Привет, это проверка резервного распознавания.');
    expect(result.signals).toContain('status:reconnecting');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
