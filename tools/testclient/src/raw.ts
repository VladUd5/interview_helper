import { GRPC_MODULE, PROTO_MODULE, loadBundleModule } from '@ia/bundle-tools/loader';
import { clientCredentials } from './tls.js';

/** Client built from the real client's own protocol code and grpc-js, with its channel options. */
export function connect(addr: string, opts: { token?: string; secure?: boolean; caFile?: string } = {}): { client: any; close(): void } {
  const grpc = loadBundleModule(GRPC_MODULE);
  const credentials = clientCredentials(opts, grpc.credentials);
  const proto = loadBundleModule(PROTO_MODULE);
  const client = new proto.InterviewServiceClient(addr, credentials, {
    interceptors: [
      (options: unknown, nextCall: (o: unknown) => unknown) =>
        new grpc.InterceptingCall(nextCall(options), {
          start: (metadata: any, listener: unknown, next: (m: unknown, l: unknown) => void) => {
            if (opts.token) metadata.add('authorization', `Bearer ${opts.token}`);
            next(metadata, listener);
          },
        }),
    ],
    'grpc.keepalive_time_ms': 10000,
    'grpc.keepalive_timeout_ms': 5000,
  });
  return { client, close: () => client.close() };
}
