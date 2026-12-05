import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

// Locate the source contract from both src and the compiled dist/src tree.
function findProto(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, 'proto', 'assistant', 'v1', 'meeting.proto');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('proto/assistant/v1/meeting.proto not found');
    dir = parent;
  }
}

export const NATIVE_PROTO_PATH = findProto();

const definition = protoLoader.loadSync(NATIVE_PROTO_PATH, {
  keepCase: false,
  longs: Number,
  defaults: true,
  oneofs: true,
});
const pkg = grpc.loadPackageDefinition(definition) as any;

export const nativeMeetingService: grpc.ServiceDefinition = pkg.assistant.v1.MeetingService.service;
