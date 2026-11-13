import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import protobuf from 'protobufjs';
import { bundleAvailable, loadBundleModule, PROTO_MODULE } from '@ia/bundle-tools/loader';

const protoPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../proto/interview.proto');
const have = bundleAvailable();
if (!have) console.warn('GHOSTGPT_MAIN_JS bundle not found: proto compatibility tests are skipped');
const d = describe.skipIf(!have);

const root = protobuf.loadSync(protoPath);
root.resolveAll();

function collect(ns: protobuf.NamespaceBase, out: protobuf.Type[]): void {
  for (const n of ns.nestedArray) {
    if (n instanceof protobuf.Type) out.push(n);
    if ((n as protobuf.NamespaceBase).nestedArray && !(n instanceof protobuf.Type)) collect(n as protobuf.NamespaceBase, out);
  }
}
const types: protobuf.Type[] = [];
collect(root.lookup('interview') as protobuf.Namespace, types);
const usedMessageNames = types.map((t) => t.name);

function scalar(type: string, name: string, n: number): unknown {
  switch (type) {
    case 'string': return `s-${name}`;
    case 'bytes': return Buffer.from([1, 2, 3, n]);
    case 'bool': return true;
    case 'double': case 'float': return 1.5;
    case 'int64': case 'uint64': case 'sint64': case 'fixed64': case 'sfixed64': return 12345;
    default: return 7;
  }
}

export function fillAllFields(T: protobuf.Type, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const f of T.fieldsArray) {
    f.resolve();
    n++;
    let one: unknown;
    if (f.resolvedType instanceof protobuf.Enum) {
      one = Object.values(f.resolvedType.values).find((v) => v !== 0) ?? 0;
    } else if (f.resolvedType instanceof protobuf.Type) {
      if (f.resolvedType.fullName === '.google.protobuf.Timestamp') one = new Date(1700000000123);
      else if (depth >= 3) { if (f.repeated || f.map) continue; else continue; }
      else one = fillAllFields(f.resolvedType, depth + 1);
    } else one = scalar(f.type, f.name, n);
    if (f.map) out[f.name] = { k1: one };
    else if (f.repeated) out[f.name] = [one, one];
    else out[f.name] = one;
  }
  return out;
}

d('proto compatibility with the client bundle', () => {
  const bundle = have ? loadBundleModule(PROTO_MODULE) : {};

  it('AudioChunk is encoded byte for byte like the client', () => {
    const T = root.lookupType('interview.AudioChunk');
    const m = { sessionId: 's1', data: Buffer.from([1, 2, 3]), format: 'pcm', speaker: 'user', ragEnabled: true };
    expect(Buffer.from(T.encode(T.create(m)).finish()).toString('hex')).toBe('0a02733112030102031a0370636d2a04757365723001');
  });

  it.each(usedMessageNames)('%s is read by both sides', (name) => {
    const T = root.lookupType('interview.' + name);
    const sample = fillAllFields(T);
    const B = bundle[name];
    const fromBundle: Uint8Array = B.encode(B.fromPartial(sample)).finish();
    const ours = T.encode(T.decode(fromBundle)).finish();
    expect(B.toJSON(B.decode(ours))).toEqual(B.toJSON(B.fromPartial(sample)));
    expect(Buffer.from(ours).toString('hex')).toBe(Buffer.from(fromBundle).toString('hex'));
  });

  it('proto has exactly 31 methods and paths match the client', () => {
    const svc = root.lookupService('interview.InterviewService');
    expect(Object.keys(svc.methods)).toHaveLength(31);
    for (const m of Object.keys(svc.methods))
      expect(bundle.InterviewServiceService[m[0]!.toLowerCase() + m.slice(1)].path).toBe('/interview.InterviewService/' + m);
  });
});
