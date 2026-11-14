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
    expect(c.engine.earlyStart).toBe(false);
  });
  it('заданные значения применяются', () => {
    const c = loadConfig({ GRPC_PORT: '6000', SHOW_TRACKER: '0', PAUSE_MS: '50', EARLY_START: 'true' });
    expect(c.grpcPort).toBe(6000);
    expect(c.engine.showTracker).toBe(false);
    expect(c.engine.pauseMs).toBe(50);
    expect(c.engine.earlyStart).toBe(true);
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
