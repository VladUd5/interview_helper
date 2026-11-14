import fs from 'node:fs';
import pino, { type Logger } from 'pino';
import { loadConfig, type EngineConfig } from '../config.js';
import type { SpeechProvider } from './speech.js';
import type { TextProvider, TextProviders } from './text.js';
import { FakeSpeech, type FakeUtterance } from './speech-fake.js';
import { DeepgramSpeech } from './speech-deepgram.js';
import { FakeText } from './text-fake.js';

/** Providers by environment; real ones are added with the speech and text adapters. */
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
  const text: TextProviders = (provider): TextProvider => {
    if (provider === 'fake') return fake;
    throw new Error(`Unknown text provider "${provider}"`);
  };
  return { speech, text };
}
