import fs from 'node:fs';
import type { SpeechProvider } from './speech.js';
import type { TextProvider, TextProviders } from './text.js';
import { FakeSpeech, type FakeUtterance } from './speech-fake.js';
import { FakeText } from './text-fake.js';

/** Providers by environment; real ones are added with the speech and text adapters. */
export function createProviders(env: NodeJS.ProcessEnv): { speech: SpeechProvider; text: TextProviders } {
  const name = env.SPEECH_PROVIDER?.trim() || 'fake';
  let speech: SpeechProvider;
  if (name === 'fake') {
    const file = env.FAKE_SPEECH_SCRIPT?.trim();
    speech = new FakeSpeech(file ? (JSON.parse(fs.readFileSync(file, 'utf8')) as FakeUtterance[]) : []);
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
