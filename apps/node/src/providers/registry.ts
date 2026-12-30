import fs from 'node:fs';
import { isAbsolute } from 'node:path';
import pino, { type Logger } from 'pino';
import { loadConfig, type EngineConfig } from '../config.js';
import type { SpeechProvider } from './speech.js';
import type { TextProvider, TextProviders } from './text.js';
import { FakeSpeech, type FakeUtterance } from './speech-fake.js';
import { DeepgramSpeech } from './speech-deepgram.js';
import { NexaraSpeech } from './speech-nexara.js';
import { DEFAULT_OPENROUTER_STT_MODEL, OpenRouterSpeech } from './speech-openrouter.js';
import { FallbackSpeechProvider } from './speech-fallback.js';
import { VoskSpeech } from './speech-vosk.js';
import { FakeText } from './text-fake.js';
import { isRubRoute, resolveRubRoute } from './rub-routes.js';
import { OpenAiText } from './text-openai.js';
import { CodexText } from './text-codex.js';
import { CircuitBreaker, wrapTextProviderWithCircuitBreaker } from './circuit-breaker.js';
import type { SpeechConnectionsRecorder } from './speech-connections.js';

/** Providers by environment; text providers other than `fake` read PROVIDER_<NAME>_URL and PROVIDER_<NAME>_KEY on first use. */
export function createProviders(
  env: NodeJS.ProcessEnv,
  deps?: { config: EngineConfig; log: Logger; connections?: SpeechConnectionsRecorder; onCircuitBreakerTrip?: () => void },
): { speech: SpeechProvider; text: TextProviders; closeText(): Promise<void> } {
  const name = env.SPEECH_PROVIDER?.trim() || 'fake';
  let speech: SpeechProvider;
  if (name === 'fake') {
    if (env.NODE_ENV === 'production') throw new Error('SPEECH_PROVIDER=fake is not allowed in production');
    const file = env.FAKE_SPEECH_SCRIPT?.trim();
    speech = new FakeSpeech(file ? (JSON.parse(fs.readFileSync(file, 'utf8')) as FakeUtterance[]) : []);
  } else if (name === 'deepgram') {
    const apiKey = env.DEEPGRAM_API_KEY?.trim();
    if (!apiKey) throw new Error('SPEECH_PROVIDER=deepgram requires DEEPGRAM_API_KEY');
    speech = new DeepgramSpeech({ apiKey, config: deps?.config ?? loadConfig(env).engine, log: deps?.log ?? pino({ level: 'silent' }), connections: deps?.connections });
  } else if (name === 'nexara') {
    const apiKey = env.NEXARA_API_KEY?.trim() ?? '';
    const apiKeys = env.NEXARA_API_KEYS
      ? env.NEXARA_API_KEYS.split(/[\s,;]+/).map((key) => key.trim()).filter(Boolean)
      : [];
    const keysFile = env.NEXARA_API_KEYS_FILE?.trim() || undefined;
    if (env.NEXARA_DELAY_MS !== undefined && env.NEXARA_DELAY_MS !== '80') {
      throw new Error('NEXARA_DELAY_MS must be 80; Nexara delay is fixed');
    }
    const streamLimit = env.NEXARA_MAX_STREAMS?.trim();
    if (streamLimit && !/^[1-8]$/.test(streamLimit)) throw new Error('NEXARA_MAX_STREAMS must be an integer from 1 to 8');
    const stateFile = env.NEXARA_KEY_STATE_FILE?.trim() || undefined;
    const defaultMinutesRaw = env.NEXARA_KEY_DEFAULT_MINUTES?.trim();
    const defaultBudgetMinutes = defaultMinutesRaw && Number.isFinite(Number(defaultMinutesRaw)) && Number(defaultMinutesRaw) > 0
      ? Number(defaultMinutesRaw)
      : 120;
    const realtimeRateRaw = env.NEXARA_REALTIME_RATE_PER_SEC?.trim();
    const realtimeRatePerSec = realtimeRateRaw && Number.isFinite(Number(realtimeRateRaw)) && Number(realtimeRateRaw) > 0
      ? Number(realtimeRateRaw)
      : undefined;
    const minRubRaw = env.NEXARA_KEY_MIN_RUB?.trim();
    const minRemainingRub = minRubRaw !== undefined && minRubRaw !== '' && Number.isFinite(Number(minRubRaw)) && Number(minRubRaw) >= 0
      ? Number(minRubRaw)
      : undefined;
    const billingSyncIntervalRaw = env.NEXARA_BILLING_SYNC_INTERVAL_MS?.trim();
    const billingSyncIntervalMs = billingSyncIntervalRaw && Number.isFinite(Number(billingSyncIntervalRaw)) && Number(billingSyncIntervalRaw) > 0
      ? Number(billingSyncIntervalRaw)
      : 86_400_000;
    const billingSyncEnabled = env.NEXARA_BILLING_SYNC_ENABLED?.trim() !== '0'
      && Boolean(keysFile || apiKeys.length > 0 || apiKey);
    const providerLog = deps?.log ?? pino({ level: 'silent' });
    const nexara = new NexaraSpeech({
      apiKey,
      apiKeys,
      keysFile,
      maxStreams: streamLimit ? Number(streamLimit) : 8,
      stateFile,
      defaultBudgetMinutes,
      realtimeRatePerSec,
      minRemainingRub,
      billingSyncEnabled,
      billingSyncIntervalMs,
      log: providerLog,
      connections: deps?.connections,
    });
    const openRouterKey = env.PROVIDER_OPENROUTER_KEY?.trim();
    if (env.OPENROUTER_STT_FALLBACK?.trim() !== '0' && openRouterKey) {
      const baseUrl = env.PROVIDER_OPENROUTER_URL?.trim() || 'https://openrouter.ai/api/v1';
      const model = env.OPENROUTER_STT_MODEL?.trim() || DEFAULT_OPENROUTER_STT_MODEL;
      speech = new FallbackSpeechProvider({
        primary: nexara,
        fallback: new OpenRouterSpeech({ baseUrl, apiKey: openRouterKey, model, log: providerLog }),
        log: providerLog,
        fallbackName: 'openrouter',
      });
    } else {
      speech = nexara;
    }
  } else if (name === 'vosk' && env.NODE_ENV !== 'production') {
    const python = env.VOSK_PYTHON?.trim();
    const model = env.VOSK_MODEL_DIR?.trim();
    if (!python || !model || !isAbsolute(python) || !isAbsolute(model)) {
      throw new Error('SPEECH_PROVIDER=vosk requires absolute VOSK_PYTHON and VOSK_MODEL_DIR');
    }
    fs.accessSync(python, fs.constants.X_OK);
    fs.accessSync(model, fs.constants.R_OK | fs.constants.X_OK);
    speech = new VoskSpeech(python, model, (deps?.config ?? loadConfig(env).engine).audioBufferMs);
  } else {
    throw new Error(`Unknown speech provider "${name}"`);
  }
  const fake = new FakeText();
  const codexBin = env.REPLIKA_CODEX_BIN?.trim();
  const codex = codexBin && isAbsolute(codexBin) && env.NODE_ENV !== 'production' ? new CodexText(codexBin) : undefined;
  const log = deps?.log ?? pino({ level: 'silent' });
  const breakerCfg = deps?.config.llmBreaker ?? { failureThreshold: 3, cooldownMs: 30_000 };
  const breaker = new CircuitBreaker({
    failureThreshold: breakerCfg.failureThreshold,
    cooldownMs: breakerCfg.cooldownMs,
    onTrip: (route) => {
      log.warn({ route, cooldownMs: breakerCfg.cooldownMs }, 'LLM circuit breaker opened');
      deps?.onCircuitBreakerTrip?.();
    },
  });
  const real = new Map<string, { raw: OpenAiText; wrapped: TextProvider }>();
  const text: TextProviders = (provider): TextProvider => {
    if (provider === 'fake') return fake;
    if (provider === 'codex-local') {
      if (!codex) throw new Error('Local Codex requires an absolute REPLIKA_CODEX_BIN in development');
      return codex;
    }
    const known = real.get(provider);
    if (known) return known.wrapped;
    const id = provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const configuredUrl = env[`PROVIDER_${id}_URL`]?.trim();
    const baseUrl = isRubRoute(provider) ? resolveRubRoute(provider, configuredUrl, env.NODE_ENV === 'production') : configuredUrl;
    const apiKey = env[`PROVIDER_${id}_KEY`]?.trim();
    if (!baseUrl) throw new Error(`Text provider "${provider}" requires PROVIDER_${id}_URL`);
    if (!apiKey) throw new Error(`Text provider "${provider}" requires PROVIDER_${id}_KEY`);
    const raw = new OpenAiText({
      baseUrl, apiKey, log,
      reasoning: provider !== 'polza' && provider !== 'getapi-ru' && provider !== 'getapi',
      probePath: provider === 'openrouter' ? '/key' : '/models',
    });
    const wrapped = wrapTextProviderWithCircuitBreaker(raw, { breaker, keyFor: (model) => `${provider}:${model}` });
    real.set(provider, { raw, wrapped });
    return wrapped;
  };
  return { speech, text, async closeText() { await Promise.all([...real.values()].map(({ raw }) => raw.close())); } };
}
