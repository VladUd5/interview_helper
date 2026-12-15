import { withRuntimeBearer } from '../core/runtime-authorization.js';
import * as grpc from '@grpc/grpc-js';
import { grpcError } from './errors.js';
import { interviewService } from './proto.js';
import { nativeMeetingService } from '../native/proto.js';

/** Key is the method name with a lowercase first letter (as in the generated client). */
export type Handlers = Partial<Record<string, grpc.UntypedHandleCall>>;

const unimplemented = (name: string): grpc.UntypedHandleCall =>
  ((call: any, cb?: any) => {
    const err = grpcError(grpc.status.UNIMPLEMENTED, 'В этой версии недоступно');
    if (typeof cb === 'function') cb(err);
    else call.emit('error', err);
  }) as grpc.UntypedHandleCall;

export function createGrpcServer(handlers: Handlers, nativeHandlers?: Handlers, forwardBearer = false): grpc.Server {
  const server = new grpc.Server({
    'grpc.max_receive_message_length': 33554432,
    'grpc.keepalive_permit_without_calls': 1,
    'grpc.http2.min_ping_interval_without_data_ms': 5000,
    'grpc.http2.max_pings_without_data': 0,
  });
  const add = (service: grpc.ServiceDefinition, serviceHandlers: Handlers) => {
    const impl: grpc.UntypedServiceImplementation = {};
    for (const [name, def] of Object.entries(service)) {
      const key = def.originalName ?? name.charAt(0).toLowerCase() + name.slice(1);
      const handle = serviceHandlers[key] ?? unimplemented(key);
      impl[key] = forwardBearer ? ((call: any, callback: any) => {
        const fields = call.metadata?.get('authorization');
        const token = fields?.length === 1 && typeof fields[0] === 'string'
          ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(fields[0])?.[1] : undefined;
        const run = () => (handle as any)(call, callback);
        if (token && token.length <= 4096) return withRuntimeBearer(token, run);
        return run();
      }) as grpc.UntypedHandleCall : handle;
    }
    server.addService(service, impl);
  };
  add(interviewService, handlers);
  if (nativeHandlers !== undefined) add(nativeMeetingService, nativeHandlers);
  return server;
}
