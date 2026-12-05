import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { repoRoot } from '../config.js';
import type { SpeechOpen, SpeechProvider, SpeechSignal, SpeechStream } from './speech.js';

const BYTES_PER_MS = 32;

/** A local worker per active track; PCM is piped, never saved. */
export class VoskSpeech implements SpeechProvider {
  constructor(private readonly python: string, private readonly modelDir: string, private readonly bufferMs: number) {}

  open(options: SpeechOpen): SpeechStream {
    const script = join(repoRoot(), 'apps/node/src/providers/speech-vosk-worker.py');
    const child = spawn(this.python, ['-B', '-u', script, this.modelDir], { stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const limit = this.bufferMs * BYTES_PER_MS;
    let closed = false;

    function close(): void {
      if (closed) return;
      closed = true;
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }

    function fail(): void {
      if (closed) return;
      close();
      options.onSignal({ kind: 'closed', error: new Error('Local speech worker stopped') });
    }

    child.once('error', fail);
    child.stdin.on('error', fail);
    child.once('close', fail);
    lines.on('line', (line) => {
      if (closed) return;
      let signal: SpeechSignal;
      try { signal = JSON.parse(line) as SpeechSignal; } catch { fail(); return; }
      options.onSignal(signal);
    });

    return {
      write(pcm) {
        if (closed) return;
        if (child.stdin.writableLength + pcm.length > limit) { fail(); return; }
        child.stdin.write(pcm);
      },
      close,
    };
  }
}
