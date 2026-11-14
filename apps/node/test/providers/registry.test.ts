import { describe, expect, it } from 'vitest';
import { createProviders } from '../../src/providers/registry.js';
import { DeepgramSpeech } from '../../src/providers/speech-deepgram.js';

describe('createProviders speech', () => {
  it('deepgram без ключа не стартует', () => {
    expect(() => createProviders({ SPEECH_PROVIDER: 'deepgram' })).toThrow(/DEEPGRAM_API_KEY/);
  });
  it('deepgram с ключом создаёт настоящий провайдер', () => {
    expect(createProviders({ SPEECH_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: 'k' }).speech).toBeInstanceOf(DeepgramSpeech);
  });
});
