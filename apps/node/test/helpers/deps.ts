import pino from 'pino';
import { loadEngineConfig } from '../../src/config.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import type { EngineDeps, EventSink } from '../../src/engine/deps.js';
import { createProviders } from '../../src/providers/registry.js';

/** In-memory sink that keeps what was pushed; stand-in until the real event queue exists. */
export function memorySink(): EventSink & { events: Parameters<EventSink['push']>[0][] } {
  const events: Parameters<EventSink['push']>[0][] = [];
  return { events, push: (e) => { events.push(e); } };
}

/** Engine dependencies on fakes; override any of them. */
export function testDeps(over: Partial<EngineDeps> = {}): EngineDeps {
  const providers = createProviders({});
  return {
    core: new MemoryCore(),
    speech: providers.speech,
    text: providers.text,
    sink: memorySink(),
    prompts: { base: '', auto: '', manual: '', screenshot: '', short: '', classifier: '' },
    config: loadEngineConfig({}),
    log: pino({ level: 'silent' }),
    ...over,
  };
}
