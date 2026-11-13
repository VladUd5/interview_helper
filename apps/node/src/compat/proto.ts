import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

// works both from src (tests) and from dist: walk up to the repo's proto directory
function findProto(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const p = path.join(dir, 'proto', 'interview.proto');
    if (fs.existsSync(p)) return p;
    const up = path.dirname(dir);
    if (up === dir) throw new Error('proto/interview.proto not found');
    dir = up;
  }
}

export const PROTO_PATH = findProto();

const definition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: false,
  longs: Number,
  defaults: true,
  oneofs: true,
});

const pkg = grpc.loadPackageDefinition(definition) as any;

export const interviewService: grpc.ServiceDefinition = pkg.interview.InterviewService.service;
