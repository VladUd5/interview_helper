import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { excludeWindow } from './display-affinity.js';
import { linuxSources, streamLinuxAudio } from './linux-capture.js';
import { AudioTrack } from './native-audio.js';
import { NativeClient, type NativeConnectionOptions, type NativeSessionClient } from './native.js';

type Message = { id: number; op: string } & Record<string, unknown>;
type Event = Record<string, unknown>;
interface DesktopDependencies {
  create(options: NativeConnectionOptions): NativeSessionClient;
  protect: typeof excludeWindow;
  sources: typeof linuxSources;
  record: typeof streamLinuxAudio;
}

class DesktopError extends Error {}

function field(value: unknown, maximum: number): string {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text && Array.from(text).length <= maximum) return text;
  }
  throw new DesktopError(`Заполните поле (до ${maximum} символов).`);
}

const messages: Record<string, string> = {
  protect: 'Не удалось исключить окно из захвата. Проверьте display-affinity и X11.',
  'request-code': 'Не удалось запросить код. Проверьте адрес сервера и почту.',
  'confirm-code': 'Не удалось войти. Проверьте сервер, почту и код.',
  open: 'Не удалось начать встречу.',
  ask: 'Ответ прерван. Полученный текст сохранён на экране.',
  close: 'Встреча завершена локально, сервер не подтвердил закрытие.',
  shutdown: 'Сервер не подтвердил закрытие встречи.',
};

export class DesktopBridge {
  private client?: NativeSessionClient;
  private meetingId?: string;
  private xid?: string;
  private transition?: Promise<void>;
  private question?: { stop: AbortController; task: Promise<void> };
  private capture?: { stop: AbortController; task: Promise<void> };
  private stopping?: Promise<void>;

  constructor(private readonly emit: (event: Event) => void, private readonly deps: DesktopDependencies = {
    create: (options) => new NativeClient(options), protect: excludeWindow, sources: linuxSources, record: streamLinuxAudio,
  }) {}

  async handle(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return;
    const request = raw as Message;
    if (!Number.isSafeInteger(request.id) || request.id <= 0 || typeof request.op !== 'string') return;
    const { id, op } = request;
    try {
      if (op === 'shutdown') await this.shutdown();
      else {
        if (this.stopping) throw new DesktopError('Приложение закрывается.');
        if (this.transition) throw new DesktopError('Дождитесь завершения операции.');
        if (op === 'ask') await this.ask(request);
        else {
          const transition = this.apply(request);
          this.transition = transition;
          try { await transition; } finally { this.transition = undefined; }
        }
      }
      this.emit({ id, ok: true });
    } catch (error) {
      this.emit({ id, ok: false, message: error instanceof DesktopError
        ? error.message : Object.hasOwn(messages, op) ? messages[op] : 'Не удалось выполнить действие.' });
    }
  }

  private async apply(request: Message): Promise<void> {
    if (request.op === 'protect') {
      const xid = field(request.xid, 16);
      if (this.xid && this.xid !== xid) throw new DesktopError('Защищаемое окно уже определено.');
      await this.deps.protect(xid);
      this.xid = xid;
      return;
    }
    if (!this.xid) throw new DesktopError('Сначала подключите защиту окна.');
    if (request.op === 'request-code' || request.op === 'confirm-code') {
      if (this.client) throw new DesktopError('Вход уже выполнен.');
      await this.login(request);
      return;
    }
    if (request.op === 'open') {
      const client = this.client;
      if (!client || this.meetingId) throw new DesktopError('Войдите и завершите предыдущую встречу.');
      const title = field(request.title, 200);
      const sources = request.audio === true ? await this.deps.sources().catch(() => {
        throw new DesktopError('Не найдены микрофон и системный аудиовыход. Можно начать встречу без звука.');
      }) : undefined;
      // Recheck the saved window before starting a new meeting.
      await this.deps.protect(this.xid).catch(() => { throw new DesktopError(messages.protect!); });
      if (this.stopping) return;
      this.meetingId = (await client.openMeeting(title)).meetingId;
      if (sources && !this.stopping) this.startCapture(client, this.meetingId, sources);
      return;
    }
    if (request.op === 'close') return this.closeMeeting();
    throw new DesktopError('Неизвестное действие.');
  }

  private async login(request: Message): Promise<void> {
    const email = field(request.email, 254);
    const code = request.op === 'confirm-code' ? field(request.code, 32) : undefined;
    const client = this.deps.create({
      addr: field(request.addr, 320), secure: request.secure === true,
      caFile: request.caFile ? field(request.caFile, 4096) : undefined,
    });
    try {
      if (code === undefined) await client.requestLoginCode(email);
      else {
        await client.confirmLogin(email, code);
        this.client = client;
      }
    } finally {
      if (this.client !== client) client.close();
    }
  }

  private async ask({ id, text }: Message): Promise<void> {
    if (!this.client || !this.meetingId || this.question) {
      throw new DesktopError('Начните встречу или дождитесь текущего ответа.');
    }
    const question = field(text, 4000);
    const stop = new AbortController();
    const task = this.client.askText(this.meetingId, question, (delta) => {
      this.emit({ id, event: 'delta', text: delta });
    }, stop.signal);
    this.question = { task, stop };
    try { await task; } finally { this.question = undefined; }
  }

  private startCapture(client: NativeSessionClient, meetingId: string, sources: Awaited<ReturnType<typeof linuxSources>>): void {
    const stop = new AbortController();
    const task = this.deps.record({
      client, meetingId, sources, signal: stop.signal, reconnect: true,
      utterance: ({ text, track }) => this.emit({ event: 'utterance', text, track: track === AudioTrack.MICROPHONE ? 'microphone' : 'system' }),
      error: (detail) => this.emit({
        event: 'audio-loss',
        message: `${detail.startsWith('[audio] microphone:') ? 'Микрофон' : 'Системный звук'}: часть аудио не передана.`,
      }),
    }).catch(() => {
      if (!stop.signal.aborted) this.emit({ event: 'audio-loss', message: 'Захват прервался. Часть аудио не передана.' });
    }).then(() => {
      if (!stop.signal.aborted) this.emit({ event: 'audio-stopped' });
    });
    this.capture = { stop, task };
  }

  private async closeMeeting(): Promise<void> {
    this.question?.stop.abort();
    this.capture?.stop.abort();
    await Promise.allSettled([this.question?.task, this.capture?.task]);
    this.capture = undefined;
    const id = this.meetingId;
    this.meetingId = undefined;
    if (id) await this.client?.closeMeeting(id);
  }

  shutdown(): Promise<void> {
    this.stopping ??= this.dispose();
    return this.stopping;
  }

  private async dispose(): Promise<void> {
    this.question?.stop.abort();
    this.capture?.stop.abort();
    await this.transition?.catch(() => undefined);
    try { await this.closeMeeting(); } finally { this.client?.close(); this.client = undefined; }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let broken = false;
  const bridge = new DesktopBridge((event) => {
    if (broken) return;
    if (process.stdout.writableLength > 64 * 1024) {
      broken = true;
      lines.close();
      return;
    }
    process.stdout.write(JSON.stringify(event) + '\n');
  });
  lines.on('line', (line: string) => {
    if (line.length > 32 * 1024) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    if (message && typeof message === 'object' && 'op' in message && message.op === 'shutdown') {
      void bridge.handle(message).finally(() => lines.close());
    } else void bridge.handle(message);
  });
  const stop = () => lines.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdout.once('error', () => { broken = true; stop(); });
  lines.once('close', () => {
    process.stdin.pause();
    void bridge.shutdown().catch(() => undefined).finally(() => {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    });
  });
}
