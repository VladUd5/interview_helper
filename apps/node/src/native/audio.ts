import { AsyncLocalStorage } from 'node:async_hooks';
import * as grpc from '@grpc/grpc-js';
import type { Verifier } from '../compat/auth.js';
import { grpcError } from '../compat/errors.js';
import type { Handlers } from '../compat/server.js';
import { EngineError, type LaneHandle, type MeetingEngine } from '../engine/engine.js';
import { authenticate, failure, meetingId } from './meeting.js';

const MAX_PCM_BYTES = 6400;
// Fixed v1 delivery bounds, independent of provider reconnect buffering.
const OUTPUT_MAX_BYTES = 256 * 1024;
const OUTPUT_MAX_EVENTS = 256;
const EVENT_OVERHEAD_BYTES = 64;

type Request = { open?: { meetingId?: unknown; track?: unknown; expectedEpoch?: unknown; commandLease?: unknown }; pcm?: Buffer; frame?: string };
type Response = { ready: object } | { utterance: { id: string; track: number; text: string; startMs: number; endMs: number } };
type Call = grpc.ServerDuplexStream<Request, Response>;

/** No promise-per-chunk queue: Readable is paused throughout auth and lane attachment. */
export function nativeAudioHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  return {
    streamAudio: ((call: Call) => {
      let handle: LaneHandle | undefined;
      let stopped = false;
      let authenticated = false;
      let opened = false;
      let attaching = false;
      let ready = false;
      let inputEnded = false;
      let blocked = false;
      let track = 0;
      let queuedBytes = 0;
      const queue: { event: Response; bytes: number }[] = [];

      const release = () => {
        const acquired = handle; handle = undefined;
        try { acquired?.close(); } catch { /* lane already detached */ }
      };
      const cleanup = () => {
        call.removeListener('data', onAuthorizedData);
        call.removeListener('end', onInputEnd);
        call.removeListener('cancelled', cancel);
        call.removeListener('close', cancel);
        call.removeListener('error', cancel);
        call.removeListener('drain', onDrain);
        queue.length = 0; queuedBytes = 0;
        release();
      };
      const cancel = () => { if (!stopped) { stopped = true; cleanup(); } };
      const fail = (error: grpc.ServiceError) => {
        if (stopped) return;
        stopped = true; cleanup(); call.emit('error', error);
      };
      const invalid = () => fail(failure(new EngineError('bad_request')));
      const flush = () => {
        if (stopped || !ready || blocked) return;
        try {
          while (!stopped && queue.length) {
            handle?.checkActive?.();
            // write(false) has accepted this message; wait for drain, never replay it.
            const item = queue.shift()!; queuedBytes -= item.bytes;
            if (!call.write(item.event)) { blocked = true; return; }
          }
          if (!stopped && inputEnded && !attaching) {
            stopped = true; cleanup(); call.end();
          }
        } catch (error) { fail(failure(error)); }
      };
      const enqueue = (event: Response, bytes: number, first = false) => {
        if (stopped) return;
        if (queue.length >= OUTPUT_MAX_EVENTS || queuedBytes + bytes > OUTPUT_MAX_BYTES) {
          fail(failure(new EngineError('limit'))); return;
        }
        const item = { event, bytes };
        if (first) queue.unshift(item); else queue.push(item);
        queuedBytes += bytes; flush();
      };
      function onDrain() { blocked = false; flush(); }
      function onInputEnd() {
        if (stopped) return;
        inputEnded = true;
        // Detach after delivering only events already received. This is not a provider flush.
        if (authenticated && !opened) invalid(); else flush();
      }
      function onData(request: Request) {
        if (stopped) return;
        try {
          const hasOpen = request.open !== undefined;
          const hasPcm = request.pcm !== undefined;
          if (!authenticated || attaching || inputEnded || hasOpen === hasPcm) { invalid(); return; }
          if (!opened) {
            if (!hasOpen || !request.open) { invalid(); return; }
            const id = meetingId(request.open.meetingId);
            const source = request.open.track;
            if (source !== 1 && source !== 2) { invalid(); return; }
            const scoped = request.open.expectedEpoch !== undefined;
            const expectedEpoch = Number(request.open.expectedEpoch);
            const commandLease = request.open.commandLease;
            if (scoped && (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1
              || typeof commandLease !== 'string' || !commandLease || commandLease.length > 2048)) { invalid(); return; }
            track = source; opened = true; attaching = true; call.pause();
            void engine.attachLane({
              meetingId: id, userId: userId!, isCancelled: () => stopped || call.cancelled, lane: track === 1 ? 'me' : 'them', activeOnly: true,
              ...(scoped ? { sessionScope: { expectedEpoch, commandLease: commandLease as string } } : {}),
              onUtterance: (u) => {
                if (stopped || inputEnded) return;
                enqueue({ utterance: { id: u.id, track, text: u.text, startMs: Math.round(u.startSec * 1000), endMs: Math.round(u.endSec * 1000) } }, Buffer.byteLength(u.text, 'utf8') + Buffer.byteLength(u.id, 'utf8') + EVENT_OVERHEAD_BYTES);
              },
              // No error means the same lane was replaced; it is not successful PCM EOF.
              onEnd: (error) => fail(error ? failure(error) : grpcError(grpc.status.ABORTED, 'Audio stream replaced')),
            }).then((acquired) => {
              attaching = false;
              if (stopped || call.cancelled) { acquired.close(); return; }
              handle = acquired;
              // Provider callbacks during attach stay queued behind ready.
              enqueue({ ready: {} }, EVENT_OVERHEAD_BYTES, true);
              ready = true; flush();
              if (!stopped && !inputEnded) call.resume();
            }, (error: unknown) => fail(failure(error)));
            return;
          }
          if (!hasPcm || !Buffer.isBuffer(request.pcm) || request.pcm.length === 0 || request.pcm.length % 2 !== 0 || request.pcm.length > MAX_PCM_BYTES) {
            invalid(); return;
          }
          handle?.audio(request.pcm);
        } catch (error) { fail(failure(error)); }
      }
      let userId: string | undefined;
      call.pause();
      const onAuthorizedData = AsyncLocalStorage.bind(onData);
      call.on('data', onAuthorizedData);
      call.on('end', onInputEnd);
      call.on('cancelled', cancel);
      call.on('close', cancel);
      call.on('error', cancel);
      call.on('drain', onDrain);
      if (call.cancelled) { cancel(); return; }
      void authenticate(call, verifier).then((user) => {
        if (stopped || call.cancelled) return;
        userId = user.userId; authenticated = true;
        if (inputEnded) invalid(); else call.resume();
      }, (error: grpc.ServiceError) => fail(error));
    }) as grpc.handleBidiStreamingCall<Request, Response>,
  };
}
