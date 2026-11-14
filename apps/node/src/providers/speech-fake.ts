import type { Lane } from '@ia/shared';
import type { SpeechOpen, SpeechProvider, SpeechSignal, SpeechStream } from './speech.js';

export interface FakeUtterance { lane: Lane; atSec: number; text: string }
export interface FakeSpeechStream extends SpeechStream { emit(s: SpeechSignal): void; readonly bytes: number; readonly closed: boolean }

const BYTES_PER_SEC = 32_000;
const WORD_SEC = 0.3;
const PAUSE_AFTER_SEC = 0.2;
const END_AFTER_SEC = 1.0;
const round = (x: number): number => Math.round(x * 1e6) / 1e6;

interface Step { atByte: number; signals: SpeechSignal[] }

/** Speech provider driven only by the bytes written to its streams, never by the clock. */
export class FakeSpeech implements SpeechProvider {
  private readonly opened: Record<Lane, FakeSpeechStream[]> = { me: [], them: [] };

  constructor(private readonly script: FakeUtterance[] = []) {}

  /** Every newly opened stream replays the script from byte 0: positions are per connection. */
  open(o: SpeechOpen): FakeSpeechStream {
    const steps = this.script.filter((u) => u.lane === o.lane).flatMap(stepsOf).sort((a, b) => a.atByte - b.atByte);
    const stream = new FakeStream(o, steps);
    this.opened[o.lane].push(stream);
    return stream;
  }

  /** Every stream opened on the lane over the provider's life, in order. */
  streams(lane: Lane): FakeSpeechStream[] {
    return [...this.opened[lane]];
  }
}

function stepsOf(u: FakeUtterance): Step[] {
  const words = u.text.split(/\s+/).filter(Boolean).length;
  const endSec = round(u.atSec + WORD_SEC * words);
  const at = (sec: number): number => Math.round(sec * BYTES_PER_SEC);
  return [
    { atByte: at(u.atSec), signals: [{ kind: 'draft', text: u.text }, { kind: 'piece', text: u.text, confidence: 0.95, startSec: u.atSec, endSec }] },
    { atByte: at(endSec + PAUSE_AFTER_SEC), signals: [{ kind: 'pause' }] },
    { atByte: at(endSec + END_AFTER_SEC), signals: [{ kind: 'utterance_end' }] },
  ];
}

class FakeStream implements FakeSpeechStream {
  bytes = 0;
  closed = false;
  private next = 0;

  constructor(private readonly o: SpeechOpen, private readonly steps: Step[]) {}

  write(pcm: Buffer): void {
    if (this.closed) return;
    this.bytes += pcm.length;
    for (let step = this.steps[this.next]; step && step.atByte <= this.bytes; step = this.steps[this.next]) {
      this.next++;
      for (const sig of step.signals) this.o.onSignal(sig);
    }
  }

  close(): void {
    this.closed = true;
  }

  emit(s: SpeechSignal): void {
    this.o.onSignal(s);
  }
}
