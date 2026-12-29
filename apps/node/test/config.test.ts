import { describe, expect, it } from 'vitest';
import { coreStartupError, loadConfig, loadEngineConfig } from '../src/config.js';

describe('config', () => {
  it('пустые значения переменных дают значения по умолчанию', () => {
    const empty = {
      GRPC_PORT: '', HTTP_PORT: ' ', LOG_LEVEL: '', QUICK_ACTIONS_FILE: '',
      PAUSE_MS: '', UTTERANCE_END_MS: '', WATCHDOG_MS: '', CONFIRM_TIMER_MS: '', ANNOUNCE_TTL_MS: '',
      READER_GRACE_MS: '', EARLY_START: '', CLASSIFIER: '', CLASSIFIER_TIMEOUT_MS: '', RACE_ON_DEADLINE: '',
      TRANSCRIPT_CHARS: '', QA_PAIRS: '', QA_ANSWER_CHARS: '', SHORT_MAX_TOKENS: '', AUDIO_BUFFER_MS: '',
      MAX_MEETINGS: '', ASKS_PER_MINUTE: '', MAX_MEETING_MS: '', NO_STREAM_CLOSE_MS: '', OUTBOX_MAX: '',
      PROBE_INTERVAL_MS: '', SHOW_TRACKER: '',
      ECHO_WINDOW_MS: '', SINGLE_WORD_ECHO_WINDOW_MS: '', ECHO_TOKEN_OVERLAP: '',
      REVERSE_ECHO_ENABLED: '', REVERSE_ECHO_WINDOW_MS: '', REVERSE_ECHO_TOKEN_OVERLAP: '',
      SINGLE_CHANNEL_ENABLED: '', SINGLE_CHANNEL_DIARIZE: '', SPEECH_DIARIZE_SINGLE_CHANNEL: '',
      SINGLE_CHANNEL_WINDOW_MS: '',
    };
    expect(loadConfig(empty)).toEqual(loadConfig({}));
    expect(loadEngineConfig(empty)).toEqual(loadEngineConfig({}));
    const c = loadConfig({});
    expect(c.grpcPort).toBe(50051);
    expect(c.httpPort).toBe(8080);
    expect(c.logLevel).toBe('info');
    expect(c.engine.pauseMs).toBe(200);
    expect(c.engine.showTracker).toBe(true);
    expect(c.engine.classifierEnabled).toBe(true);
    expect(c.engine.classifierTimeoutMs).toBe(2000);
    expect(c.engine.earlyStart).toBe(true);
    expect(c.engine.echoWindowMs).toBe(6000);
    expect(c.engine.singleWordEchoWindowMs).toBe(3500);
    expect(c.engine.echoTokenOverlap).toBe(0.65);
    expect(c.engine.reverseEchoEnabled).toBe(true);
    expect(c.engine.reverseEchoWindowMs).toBe(2500);
    expect(c.engine.reverseEchoTokenOverlap).toBe(0.85);
    expect(c.engine.singleChannelEnabled).toBe(true);
    expect(c.engine.singleChannelDiarize).toBe(false);
    expect(c.engine.singleChannelWindowMs).toBe(15000);
  });
  it('заданные значения применяются', () => {
    const c = loadConfig({
      GRPC_PORT: '6000', SHOW_TRACKER: '0', PAUSE_MS: '50', EARLY_START: 'true',
      ECHO_WINDOW_MS: '7500', ECHO_TOKEN_OVERLAP: '0.7', REVERSE_ECHO_ENABLED: 'false',
      REVERSE_ECHO_WINDOW_MS: '2000', REVERSE_ECHO_TOKEN_OVERLAP: '0.9',
      SPEECH_DIARIZE_SINGLE_CHANNEL: 'true', SINGLE_CHANNEL_WINDOW_MS: '10000',
    });
    expect(c.grpcPort).toBe(6000);
    expect(c.engine.showTracker).toBe(false);
    expect(c.engine.pauseMs).toBe(50);
    expect(c.engine.earlyStart).toBe(true);
    expect(c.engine.echoWindowMs).toBe(7500);
    expect(c.engine.echoTokenOverlap).toBe(0.7);
    expect(c.engine.reverseEchoEnabled).toBe(false);
    expect(c.engine.reverseEchoWindowMs).toBe(2000);
    expect(c.engine.reverseEchoTokenOverlap).toBe(0.9);
    expect(c.engine.singleChannelDiarize).toBe(true);
    expect(c.engine.singleChannelWindowMs).toBe(10000);
  });
  it('CORE_URL по http без NODE_SECRET — отказ запуска одной строкой', () => {
    const msg = coreStartupError({ CORE_URL: 'http://core:8090', NODE_SECRET: '' });
    expect(msg).toContain('NODE_SECRET');
    expect(msg).not.toContain('\n');
    expect(coreStartupError({ CORE_URL: 'http://core:8090' })).toBe(msg);
    expect(coreStartupError({ CORE_URL: 'http://core:8090', NODE_SECRET: 's' })).toBeUndefined();
    expect(coreStartupError({ CORE_URL: 'memory:' })).toBeUndefined();
  });
});
