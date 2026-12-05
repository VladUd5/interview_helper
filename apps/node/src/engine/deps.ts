import type { Logger } from 'pino';
import type { CoreApi, MeetingEventInput } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { SpeechProvider } from '../providers/speech.js';
import type { TextProviders } from '../providers/text.js';
import type { Prompts } from './prompt.js';
import type { MetricsRecorder } from '../metrics.js';
import type { DesktopDocumentSearch } from '../core/desktop-documents.js';

export interface EventSink { push(e: MeetingEventInput): void }

/** Empty prompts for stand-ins and tests until T17. */
export const EMPTY_PROMPTS: Prompts = { base: '', auto: '', manual: '', screenshot: '', short: '', classifier: '' };

/** Dependencies of the meeting engine. */
export interface EngineDeps {
  core: CoreApi;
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
