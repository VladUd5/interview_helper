import fs from 'node:fs';
import pino, { type Logger } from 'pino';
import { loadConfig, type EngineConfig } from '../config.js';
import type { SpeechProvider } from './speech.js';
import type { TextProvider, TextProviders } from './text.js';
import { FakeSpeech, type FakeUtterance } from './speech-fake.js';
import { DeepgramSpeech } from './speech-deepgram.js';
import { FakeText } from './text-fake.js';
import { OpenAiText } from './text-openai.js';

/** Providers by environment; text providers other than `fake` read PROVIDER_<NAME>_URL and PROVIDER_<NAME>_KEY on first use. */
export function createProviders(env: NodeJS.ProcessEnv, deps?: { config: EngineConfig; log: Logger }): { speech: SpeechProvider; text: TextProviders } {
  const name = env.SPEECH_PROVIDER?.trim() || 'fake';
  let speech: SpeechProvider;
  if (name === 'fake') {
    const file = env.FAKE_SPEECH_SCRIPT?.trim();
    speech = new FakeSpeech(file ? (JSON.parse(fs.readFileSync(file, 'utf8')) as FakeUtterance[]) : []);
  } else if (name === 'deepgram') {
    const apiKey = env.DEEPGRAM_API_KEY?.trim();
    if (!apiKey) throw new Error('SPEECH_PROVIDER=deepgram requires DEEPGRAM_API_KEY');
    speech = new DeepgramSpeech({ apiKey, config: deps?.config ?? loadConfig(env).engine, log: deps?.log ?? pino({ level: 'silent' }) });
  } else {
    throw new Error(`Unknown speech provider "${name}"`);
  }
  const fake = new FakeText();
  const log = deps?.log ?? pino({ level: 'silent' });
  const real = new Map<string, OpenAiText>();
  const text: TextProviders = (provider): TextProvider => {
    if (provider === 'fake') return fake;
    const known = real.get(provider);
    if (known) return known;
    const id = provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const baseUrl = env[`PROVIDER_${id}_URL`]?.trim();
    const apiKey = env[`PROVIDER_${id}_KEY`]?.trim();
    if (!baseUrl) throw new Error(`Text provider "${provider}" requires PROVIDER_${id}_URL`);
    if (!apiKey) throw new Error(`Text provider "${provider}" requires PROVIDER_${id}_KEY`);
    const made = new OpenAiText({ baseUrl, apiKey, log });
    real.set(provider, made);
    return made;
  };
  return { speech, text };
}
