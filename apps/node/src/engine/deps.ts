import type { MeterText } from './generation.js';
import type { Logger } from 'pino';
import type { CoreApi, CoreError, MeetingEventInput, Snapshot } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { SpeechProvider } from '../providers/speech.js';
import type { TextProviders } from '../providers/text.js';
import type { Prompts } from './prompt.js';
import type { MetricsRecorder } from '../metrics.js';
import type { DesktopDocumentSearch } from '../core/desktop-documents.js';

export interface EventSink { push(e: MeetingEventInput): void }

/** Empty prompts for stand-ins and tests until T17. */
export const EMPTY_PROMPTS: Prompts = { base: '', auto: '', manual: '', screenshot: '', short: '', classifier: '' };

/** User-scoped authorization and metered provider adapters; the engine is transport agnostic. */
export interface SessionMeter {
  readonly speech: SpeechProvider;
  readonly text: MeterText;
  prepareAudio(): Promise<void>;
  run<T>(run: () => T): T;
  close(): void;
}

export interface RuntimeMeter {
  session(options: {
    snapshot: Snapshot; runtimeId: string; epoch: number; speech: SpeechProvider; onFailure(error: unknown): void;
  }): Promise<SessionMeter>;
}

export interface RuntimeAccount {
  readonly userId: string;
  readonly failure: CoreError | undefined;
  watch(onFailure: (error: CoreError) => void): () => void;
}

/** Dependencies of the meeting engine. */
export interface EngineDeps {
  core: CoreApi;
  runtimeUsage?: RuntimeMeter;
  currentAccount?(): RuntimeAccount | undefined;
  meter?: SessionMeter;
  speech: SpeechProvider;
  text: TextProviders;
  sink: EventSink;
  prompts: Prompts;
  config: EngineConfig;
  log: Logger;
  metrics?: Pick<MetricsRecorder, 'chunkIn' | 'bytesDropped' | 'overhead'>;
  searchDocuments?: (meetingId: string, query: string, signal: AbortSignal) => Promise<string[]>;
  desktopSearchDocuments?: DesktopDocumentSearch;
}
