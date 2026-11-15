import type { Logger } from 'pino';
import type { CoreApi } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import { EngineError, type ImageIn } from './engine.js';

/** How long the request event of a screenshot turn waits for the files to be stored. */
export const FILE_WAIT_MS = 3000;

/** Refuses a request with too many, empty or oversized images; the texts go to the client as they are. */
export function checkImages(images: ImageIn[], config: Pick<EngineConfig, 'maxImages' | 'maxImageBytes'>): void {
  if (images.length > config.maxImages) throw new EngineError('bad_request', 'Слишком много изображений');
  if (images.some((i) => i.data.length === 0)) throw new EngineError('bad_request', 'Пустое изображение');
  if (images.some((i) => i.data.length > config.maxImageBytes)) throw new EngineError('bad_request', 'Изображение слишком большое');
}

/**
 * Stores the images in the core in parallel. It is done when every save has ended, when the wait is over or when `flush`
 * takes what is there; results that come later go nowhere. A failed save is logged without the content.
 */
export class Saving {
  private readonly keys: (string | null)[];
  private left: number;
  private result: string[] | null = null;
  private timer: NodeJS.Timeout | null;
  private readonly waiting: ((keys: string[]) => void)[] = [];

  constructor(a: { core: CoreApi; meetingId: string; images: ImageIn[]; log: Logger; waitMs?: number }) {
    this.keys = a.images.map(() => null); this.left = a.images.length;
    this.timer = setTimeout(() => this.flush(), a.waitMs ?? FILE_WAIT_MS);
    a.images.forEach((img, i) => {
      a.core.saveFile({ meetingId: a.meetingId, mime: img.mime, data: img.data }).then(
        ({ key }) => { this.keys[i] = key; },
        (e: unknown) => a.log.warn({ meetingId: a.meetingId, error: e instanceof Error ? e.constructor.name : typeof e }, 'screenshot file was not saved'),
      ).finally(() => { if (--this.left === 0) this.flush(); });
    });
  }

  /** Runs `cb` with the keys of the saved files, in the order of the images: now if it is done, else when it is. */
  onDone(cb: (keys: string[]) => void): void {
    if (this.result) cb(this.result); else this.waiting.push(cb);
  }

  /** Ends the wait with what has been stored so far. */
  flush(): void {
    if (this.result) return;
    const keys = this.result = this.keys.filter((k): k is string => k !== null);
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const cb of this.waiting.splice(0)) cb(keys);
  }
}
