import { randomUUID } from 'node:crypto';
import { CoreError, type Lane } from '@ia/shared';
import type { RuntimeMeter, SessionMeter } from '../engine/deps.js';
import type { MeterText } from '../engine/generation.js';
import type { SpeechProvider, SpeechStream } from '../providers/speech.js';
import type { TextEvent, TextRequest } from '../providers/text.js';
import type { HttpCore } from './http-core.js';
import { runtimeBearer, withRuntimeBearer } from './runtime-authorization.js';

export type RuntimeScope = { userId: string; meetingId: string } & (
  { runtimeId: string; epoch: number } | { summaryToken: string }
);
export type RuntimeRoute = { key: string; provider: string; model: string; kind: 'speech' | 'text' | 'vision' };
export interface RuntimeCheck { scope: RuntimeScope; routes?: RuntimeRoute[]; ticket?: string }
export interface RuntimeReserve { scope: RuntimeScope; route: RuntimeRoute; operationKey: string; seconds?: number }
export interface RuntimeTicket { id: string; units: number; expiresAt: string; duplicate: boolean }
interface ChannelUsage { started: boolean; bytes: number }
type AudioUsage = Record<Lane, ChannelUsage>;

export interface RuntimeSettle {
  userId: string; id: string; operationKey: string; used: number; providerStarted: boolean; usage?: { in: number; out: number }; audio?: AudioUsage;
}
type RuntimeCore = Pick<HttpCore, 'checkRuntime' | 'reserveRuntime' | 'settleRuntime'>;
type Lease = RuntimeTicket & { operationKey: string; until: number };
const RUNTIME_CHECK_MS = 2_500;
const AUDIO_SECONDS = 10;
const AUDIO_ROTATE_EARLY_MS = 2_750;
const PCM_BYTES_PER_SECOND = 32_000;
const TEXT_ATTEMPT_MS = 20_000;
const MAX_TOKENS = 1_024;
const MAX_TEXT_BYTES = 96 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_PCM_BYTES = PCM_BYTES_PER_SECOND * 3;

const denied = () => new CoreError('access_denied', 'Доступ или лимит исчерпан');
const unavailable = () => new CoreError('unavailable');

export class RuntimeUsage implements RuntimeMeter {
  private readonly stopSignal = new AbortController();
  private readonly outstanding = new Set<Promise<void>>();

  constructor(private readonly core: RuntimeCore, private readonly speechProvider: string) {}

  async stop(): Promise<void> {
    this.stopSignal.abort();
    await Promise.all([...this.outstanding]);
  }

  private track(promise: Promise<void>): void {
    this.outstanding.add(promise);
    void promise.finally(() => this.outstanding.delete(promise));
  }

  private async lease(scope: RuntimeScope, route: RuntimeRoute, token: string, signal: AbortSignal, seconds?: number): Promise<Lease> {
    signal.throwIfAborted();
    const operationKey = randomUUID();
    const started = performance.now();
    const ticket = await this.core.reserveRuntime({ scope, route, operationKey, ...(seconds === undefined ? {} : { seconds }) }, token, signal);
    const remaining = Date.parse(ticket?.expiresAt) - Date.now();
    if (ticket?.duplicate || !/^[a-f0-9-]{36}$/i.test(ticket?.id ?? '') || !Number.isInteger(ticket.units)
      || ticket.units < 1 || ticket.units > (seconds ?? 1) || !Number.isFinite(remaining)) throw denied();
    const until = Math.min(started + (seconds === undefined ? TEXT_ATTEMPT_MS : ticket.units * 1_000), performance.now() + remaining);
    return { ...ticket, operationKey, until };
  }

  private async settle(scope: RuntimeScope, ticket: Lease, used: number, providerStarted: boolean, reported: Pick<RuntimeSettle, 'usage' | 'audio'> = {}): Promise<void> {
    // Cleanup is bounded; an unreachable Core reconciles an ambiguous lease conservatively.
    try {
      await this.core.settleRuntime({ userId: scope.userId, id: ticket.id, operationKey: ticket.operationKey,
        used, providerStarted, ...reported }, this.stopSignal.signal);
    } catch { /* The reservation remains charged until reconciled. */ }
  }

  summary(scope: RuntimeScope, token: string): MeterText {
    return this.textMeter(scope, token, this.stopSignal.signal);
  }

  private textMeter(scope: RuntimeScope, token: string, lifetime: AbortSignal): MeterText {
    const self = this;
    return async function* (model, kind, request, open): AsyncGenerator<TextEvent> {
      const bytes = request.messages.flatMap(message => message.parts).reduce(
        (size, part) => size + (part.type === 'text' ? Buffer.byteLength(part.text) : 0), Buffer.byteLength(request.system));
      const images = request.messages.flatMap(message => message.parts).filter(part => part.type === 'image');
      if (bytes > MAX_TEXT_BYTES || images.length > 1 || images.some(image => image.data.length > MAX_IMAGE_BYTES)) throw denied();
      const abort = new AbortController();
      const signal = AbortSignal.any([request.signal, lifetime, abort.signal]);
      const route = { key: model.key, provider: model.provider, model: model.model, kind };
      const ticket = await self.lease(scope, route, token, signal);
      let started = false;
      let usage: RuntimeSettle['usage'];
      let timer: NodeJS.Timeout | undefined;
      let checks: NodeJS.Timeout | undefined;
      let currentCheck: Promise<void> | undefined;
      try {
        signal.throwIfAborted();
        if (performance.now() >= ticket.until) throw unavailable();
        timer = setTimeout(() => abort.abort(unavailable()), ticket.until - performance.now());
        timer.unref();
        checks = setInterval(() => {
            if (currentCheck || signal.aborted) return;
            currentCheck = self.core.checkRuntime({ scope, routes: [route], ticket: ticket.id }, token, signal)
              .catch(error => abort.abort(error)).finally(() => { currentCheck = undefined; });
          }, RUNTIME_CHECK_MS);
        checks.unref();
        const bounded: TextRequest = { ...request, signal, maxTokens: Math.max(1, Math.min(request.maxTokens ?? MAX_TOKENS, MAX_TOKENS)) };
        started = true;
        for await (const event of open(bounded)) {
          signal.throwIfAborted();
          if (performance.now() >= ticket.until) throw unavailable();
          if (event.type === 'usage' && Number.isInteger(event.in) && Number.isInteger(event.out)
            && event.in >= 0 && event.out >= 0 && event.in <= 10_000_000 && event.out <= 10_000_000) {
            usage = { in: event.in, out: event.out };
          }
          yield event;
        }
      } finally {
        clearTimeout(timer);
        clearInterval(checks);
        abort.abort();
        self.track(self.settle(scope, ticket, started ? 1 : 0, started, { usage }));
      }
    };
  }

  async session(a: Parameters<RuntimeMeter['session']>[0]): Promise<SessionMeter> {
    const token = runtimeBearer();
    const { snapshot, runtimeId, epoch, onFailure } = a;
    if (!token || snapshot.models.speech.provider !== this.speechProvider) throw denied();
    const scope = { userId: snapshot.userId, meetingId: snapshot.meetingId, runtimeId, epoch };
    const speechRoute: RuntimeRoute = { ...snapshot.models.speech, kind: 'speech' };
    const routes = new Map<string, RuntimeRoute>([[speechRoute.key, speechRoute]]);
    for (const model of [snapshot.models.text.primary, ...snapshot.models.text.fallbacks, snapshot.models.fast]) {
      routes.set(model.key, { key: model.key, provider: model.provider, model: model.model, kind: 'text' });
    }
    for (const model of [snapshot.models.vision.primary, ...snapshot.models.vision.fallbacks]) {
      routes.set(model.key, { key: model.key, provider: model.provider, model: model.model, kind: 'vision' });
    }
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, this.stopSignal.signal]);
    const check = { scope, routes: [...routes.values()] };
    await this.core.checkRuntime(check, token, signal);
    signal.throwIfAborted();

    const audio = new MeteredAudio(a.speech,
      () => this.lease(scope, speechRoute, token, signal, AUDIO_SECONDS),
      (ticket, reported) => {
        const used = Math.ceil(Math.max(reported.me.bytes, reported.them.bytes) / PCM_BYTES_PER_SECOND);
        const result = this.settle(scope, ticket, used, reported.me.started || reported.them.started, { audio: reported });
        this.track(result);
        return result;
      },
      fail,
    );
    let pending: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (pending || signal.aborted) return;
      const audioTicket = audio.activeTicket();
      pending = this.core.checkRuntime({ ...check, ...(audioTicket ? { ticket: audioTicket.id } : {}) }, token, signal)
        .catch(error => {
          // Rotation settles the old ticket atomically before opening the next one;
          // a heartbeat racing that transition must not reject the successor.
          if (error instanceof CoreError && error.code === 'access_denied' && audioTicket && audio.activeTicket() !== audioTicket) {
            return this.core.checkRuntime(check, token, signal).catch(fail);
          }
          fail(error);
        }).finally(() => { pending = undefined; });
    }, RUNTIME_CHECK_MS);
    timer.unref();

    function close(): void {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      clearInterval(timer);
      audio.close();
    }
    function fail(error: unknown): void {
      if (signal.aborted) return;
      close();
      onFailure(error);
    }
    return { speech: audio.speech, text: this.textMeter(scope, token, signal),
      prepareAudio: () => audio.prepare(), run: run => withRuntimeBearer(token, run), close };
  }
}

interface Channel {
  socket?: SpeechStream;
  send(pcm: Buffer): void;
  queue: Buffer[];
  queued: number;
  generation: number;
}

class MeteredAudio {
  readonly speech: SpeechProvider;
  private readonly channels = new Map<Lane, Channel>();
  private lease?: Lease;
  private rotating?: Promise<void>;
  private rotateTimer?: NodeJS.Timeout;
  private expiryTimer?: NodeJS.Timeout;
  private usage: AudioUsage = { me: { started: false, bytes: 0 }, them: { started: false, bytes: 0 } };
  private closed = false;

  constructor(provider: SpeechProvider, private readonly reserve: () => Promise<Lease>,
    private readonly settle: (lease: Lease, usage: AudioUsage) => Promise<void>,
    private readonly fail: (error: unknown) => void) {
    this.speech = {
      ...(provider.authoritativeTurns ? { authoritativeTurns: true as const } : {}),
      open: (input) => {
        const channel: Channel = { queue: [], queued: 0, generation: 0, send: (pcm) => {
          if (this.closed || this.channels.get(input.lane) !== channel) return;
          const lease = this.lease;
          if (!lease) {
            if (channel.queued + pcm.length <= MAX_PENDING_PCM_BYTES) {
              channel.queue.push(Buffer.from(pcm));
              channel.queued += pcm.length;
            }
            if (!this.rotating) void this.advance(true).catch(this.fail);
            return;
          }
          if (performance.now() >= lease.until) { this.fail(unavailable()); return; }
          const track = this.usage[input.lane];
          const room = lease.units * PCM_BYTES_PER_SECOND - track.bytes;
          if (room <= 0) return; // A burst cannot consume unauthorized PCM.
          const slice = pcm.length > room ? pcm.subarray(0, room) : pcm;
          track.started = true;
          try {
            if (!channel.socket) {
              const generation = ++channel.generation;
              channel.socket = provider.open({ ...input, onSignal: (message) => {
                if (channel.generation === generation) input.onSignal(message);
              } });
            }
            track.bytes += slice.length;
            channel.socket.write(slice);
          } catch (error) { this.fail(error); }
        } };
        this.channels.set(input.lane, channel);
        return {
          write: channel.send,
          close: () => {
            if (this.channels.get(input.lane) === channel) this.channels.delete(input.lane);
            this.stopSocket(channel);
            channel.queue.length = 0;
            channel.queued = 0;
          },
        };
      },
    };
  }

  activeTicket(): Lease | undefined { return this.lease; }

  prepare(): Promise<void> {
    if (this.closed) return Promise.reject(denied());
    if (this.lease && performance.now() < this.lease.until) return Promise.resolve();
    return this.advance(true);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.rotateTimer);
    clearTimeout(this.expiryTimer);
    for (const channel of this.channels.values()) {
      this.stopSocket(channel);
      channel.queue.length = 0;
    }
    this.channels.clear();
    void this.finishSlice();
  }

  private stopSocket(channel: Channel): void {
    const socket = channel.socket;
    channel.socket = undefined;
    channel.generation++;
    if (socket?.abort) socket.abort();
    else socket?.close();
  }

  private finishSlice(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    if (!lease) return Promise.resolve();
    const reported = this.usage;
    // A live socket can bill during silence even when this slice contained no PCM.
    this.usage = {
      me: { started: this.channels.get('me')?.socket !== undefined, bytes: 0 },
      them: { started: this.channels.get('them')?.socket !== undefined, bytes: 0 },
    };
    return this.settle(lease, reported);
  }

  private advance(reserve: boolean): Promise<void> {
    if (this.rotating) return this.rotating;
    this.rotating = (async () => {
      if (!reserve) {
        await this.finishSlice();
        return;
      }
      if (this.closed) {
        await this.finishSlice();
        return;
      }
      // Overlapping renewal: reserve the next slice while the current slice is still valid
      // so live PCM keeps flowing without blocking on settle+reserve latency.
      const previous = this.lease;
      if (previous && performance.now() < previous.until) {
        let nextLease: Lease;
        try {
          nextLease = await this.reserve();
        } catch (err) {
          await this.finishSlice().catch(() => undefined);
          throw err;
        }
        if (this.closed || performance.now() >= nextLease.until) {
          await this.finishSlice().catch(() => undefined);
          await this.settle(nextLease, { me: { started: false, bytes: 0 }, them: { started: false, bytes: 0 } });
          throw unavailable();
        }
        const reported = this.usage;
        this.usage = {
          me: { started: this.channels.get('me')?.socket !== undefined, bytes: 0 },
          them: { started: this.channels.get('them')?.socket !== undefined, bytes: 0 },
        };
        this.lease = nextLease;
        await this.settle(previous, reported);
      } else {
        await this.finishSlice();
        if (this.closed) return;
        const lease = await this.reserve();
        if (this.closed || performance.now() >= lease.until) {
          await this.settle(lease, { me: { started: false, bytes: 0 }, them: { started: false, bytes: 0 } });
          throw unavailable();
        }
        this.lease = lease;
      }
      const lease = this.lease!;
      for (const channel of this.channels.values()) {
        const queue = channel.queue.splice(0);
        channel.queued = 0;
        for (const pcm of queue) channel.send(pcm);
      }
      if (this.closed) return;
      clearTimeout(this.rotateTimer);
      clearTimeout(this.expiryTimer);
      // If Core gets slow or stops responding, sockets cannot outlive authorization.
      this.expiryTimer = setTimeout(() => {
        if (this.usage.me.started || this.usage.them.started || this.rotating) this.fail(unavailable());
        else void this.finishSlice();
      }, lease.until - performance.now());
      this.expiryTimer.unref();
      const renewIn = Math.max((lease.until - performance.now()) / 2, lease.until - performance.now() - AUDIO_ROTATE_EARLY_MS);
      this.rotateTimer = setTimeout(() => {
        const rendered = this.usage.me.bytes > 0 || this.usage.them.bytes > 0;
        const attached = this.channels.size > 0;
        if (!attached || !rendered) {
          // No connection is left idle with a billable provider.
          for (const channel of this.channels.values()) {
            this.stopSocket(channel);
          }
        }
        void this.advance(attached && rendered).catch(this.fail);
      }, renewIn);
      this.rotateTimer.unref();
    })().finally(() => { this.rotating = undefined; });
    return this.rotating;
  }
}
