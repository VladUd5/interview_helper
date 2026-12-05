import { expect, it, vi } from 'vitest';
import pino from 'pino';
import { createProviders } from '../../src/providers/registry.js';
import { DeepgramSpeech } from '../../src/providers/speech-deepgram.js';
import { createSpeechConnections } from '../../src/providers/speech-connections.js';
import { loadEngineConfig } from '../../src/config.js';

vi.mock('../../src/providers/speech-deepgram.js', () => ({ DeepgramSpeech: vi.fn(class {}) }));

it('passes the optional transport recorder to Deepgram without changing the speech interface', () => {
  const connections = createSpeechConnections('deepgram');
  const config = loadEngineConfig({});
  const log = pino({ level: 'silent' });
  createProviders({ SPEECH_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: 'local-key' }, { config, log, connections });
  expect(DeepgramSpeech).toHaveBeenCalledWith({ apiKey: 'local-key', config, log, connections });
});
