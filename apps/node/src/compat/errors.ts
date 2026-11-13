import * as grpc from '@grpc/grpc-js';

export function grpcError(code: grpc.status, text: string): grpc.ServiceError {
  return Object.assign(new Error(text), {
    code,
    details: text,
    metadata: new grpc.Metadata(),
  }) as grpc.ServiceError;
}
