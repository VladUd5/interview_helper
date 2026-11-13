// Reconstructs proto/interview.proto from the ts-proto generated code of the client bundle.
// Usage: node tools/bundle/gen-proto.mjs [outFile]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBundleModule, PROTO_MODULE } from './loader.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// method -> [request, response]; request/response stream flags come from the bundle
const METHODS = [
  ['StartEmailLogin', 'EmailCodeRequest', 'EmailCodeResponse'],
  ['ConfirmEmailLogin', 'ConfirmEmailCodeRequest', 'UserWithToken'],
  ['StartEmailRegistration', 'RegistrationRequest', 'EmailCodeResponse'],
  ['ConfirmEmailRegistration', 'ConfirmEmailCodeRequest', 'UserWithToken'],
  ['GetUserInfo', 'GetUserInfoRequest', 'UserInfo'],
  ['GetUserSubscription', 'GetUserSubscriptionRequest', 'GetUserSubscriptionResponse'],
  ['CreateSession', 'CreateSessionRequest', 'Session'],
  ['CompleteSession', 'CompleteSessionRequest', 'Empty'],
  ['UpdateSessionSettings', 'UpdateSessionSettingsRequest', 'UpdateSessionSettingsResponse'],
  ['StreamAudio', 'AudioChunk', 'TranscriptionResult'],
  ['SendManualMessage', 'SendManualMessageRequest', 'AIResponseChat'],
  ['SendImage', 'SendImageRequest', 'AIResponseChat'],
  ['SendImages', 'SendImagesRequest', 'AIResponseChat'],
  ['ListSessions', 'ListSessionsRequest', 'ListSessionsResponse'],
  ['GetLanguages', 'GetLanguagesRequest', 'GetLanguagesResponse'],
  ['GetUserLanguage', 'GetUserLanguageRequest', 'GetUserLanguageResponse'],
  ['SetUserLanguage', 'SetUserLanguageRequest', 'SetUserLanguageResponse'],
  ['GetQuickActions', 'GetQuickActionsRequest', 'GetQuickActionsResponse'],
  ['GetUserContext', 'GetUserContextRequest', 'UserContext'],
  ['SetUserContext', 'SetUserContextRequest', 'UserContext'],
  ['DeleteUserContext', 'DeleteUserContextRequest', 'Empty'],
  ['SetAiCheckboxesEnabled', 'SetAiCheckboxesEnabledRequest', 'SetAiCheckboxesEnabledResponse'],
  ['GetTrackerStages', 'GetTrackerStagesRequest', 'GetTrackerStagesResponse'],
  ['AnalyzeTrackerProgress', 'AnalyzeTrackerProgressRequest', 'AnalyzeTrackerProgressResponse'],
  ['GetSessionProgress', 'GetSessionProgressRequest', 'GetSessionProgressResponse'],
  ['MarkTrackerQuestion', 'MarkTrackerQuestionRequest', 'MarkTrackerQuestionResponse'],
  ['AnalyzeClientPortrait', 'AnalyzeClientPortraitRequest', 'AnalyzeClientPortraitResponse'],
  ['GetClientPortrait', 'GetClientPortraitRequest', 'AnalyzeClientPortraitResponse'],
  ['UploadFile', 'FileUploadRequest', 'FileUploadResponse'],
  ['ExecuteCode', 'ExecuteCodeRequest', 'ExecuteCodeResponse'],
  ['SynthesizeText', 'SynthesizeTextRequest', 'SynthesizeTextResponse'],
];

const GOOGLE = {
  Timestamp: ['google.protobuf.Timestamp', 'google/protobuf/timestamp.proto'],
  Empty: ['google.protobuf.Empty', 'google/protobuf/empty.proto'],
  Duration: ['google.protobuf.Duration', 'google/protobuf/duration.proto'],
};
const SCALARS = new Set(['string', 'bytes', 'bool', 'double', 'float', 'int32', 'uint32', 'sint32', 'fixed32', 'sfixed32', 'int64', 'uint64', 'sint64', 'fixed64', 'sfixed64']);
const WIRE = { string: 2, bytes: 2, bool: 0, double: 1, float: 5, int32: 0, uint32: 0, sint32: 0, fixed32: 5, sfixed32: 5, int64: 0, uint64: 0, sint64: 0, fixed64: 1, sfixed64: 1 };

const snake = (s) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

function analyze(name, mod) {
  const src = mod[name].encode.toString();
  const tags = [...src.matchAll(/\.uint32\((\d+)\)/g)];
  const fields = new Map();
  for (const m of tags) {
    const tag = Number(m[1]);
    const number = tag >> 3, wire = tag & 7;
    const before = src.slice(0, m.index);
    const after = src.slice(m.index + m[0].length);
    const call = /^\.(\w+)\(/.exec(after);
    if (!call) throw new Error(`${name}: cannot parse tag ${tag}`);
    const optional = (fname) => new RegExp(`void 0 !== \\w+\\.${fname} &&\\s*\\w+$`).test(before);
    let f;
    if (call[1] === 'fork') {
      const map = /Object\.entries\(\w+\.(\w+)\)\.forEach\(\([^)]*\) => \{\s*\w+\.(\w+)\.encode\(\s*\{[^}]*\},\s*\w+$/.exec(before);
      const msg = /(?:(\w+)\.)?(\w+)\.encode\(\s*(?:I\(\s*)?(\w+)(?:\.(\w+))?\s*\)?,\s*\w+$/.exec(before);
      const packed = /^;?\s*for \(const \w+ of \w+\.(\w+)\)\s*\w+\.(\w+)\(/.exec(after.replace(/^\.fork\(\)/, ''));
      if (map) f = { number, wire, name: map[1], map: map[2] };
      else if (msg) {
        const [, , type, arg, fld] = msg;
        if (fld) f = { number, wire, name: fld, type, rep: false };
        else {
          const loop = /for \(const (\w+) of \w+\.(\w+)\)\s*(?:\(?\s*)?[\w.]*$/.exec(before.slice(0, msg.index));
          if (!loop) throw new Error(`${name}: cannot find loop for tag ${tag}`);
          f = { number, wire, name: loop[2], type, rep: true };
        }
      } else if (packed) f = { number, wire, name: packed[1], type: packed[2], rep: true, packed: true };
      else throw new Error(`${name}: unrecognised length-delimited field, tag ${tag}`);
    } else {
      const type = call[1];
      if (!SCALARS.has(type)) throw new Error(`${name}: unknown writer ${type}`);
      const loop = /for \(const (\w+) of \w+\.(\w+)\)\s*\w+$/.exec(before);
      if (loop) f = { number, wire, name: loop[2], type, rep: true };
      else {
        const arg = /^\.\w+\(\s*\w+\.(\w+)/.exec(after);
        if (!arg) throw new Error(`${name}: cannot find field name for tag ${tag}`);
        f = { number, wire, name: arg[1], type, opt: optional(arg[1]) };
      }
      if (WIRE[type] !== wire) throw new Error(`${name}.${f.name}: wire type ${wire} does not match ${type}`);
    }
    if (fields.has(number)) throw new Error(`${name}: duplicate field number ${number}`);
    fields.set(number, f);
  }
  return [...fields.values()].sort((a, b) => a.number - b.number);
}

export function generate(mod) {
  const queue = [];
  for (const [, req, res] of METHODS) queue.push(req, res);
  const messages = new Map(); // name -> fields
  const imports = new Set();
  const mapEntries = new Set();
  while (queue.length) {
    const n = queue.shift();
    if (GOOGLE[n]) { imports.add(GOOGLE[n][1]); continue; }
    if (messages.has(n) || mapEntries.has(n)) continue;
    if (!mod[n]?.encode) throw new Error('no message ' + n);
    const fields = analyze(n, mod);
    messages.set(n, fields);
    for (const f of fields) {
      if (f.map) { mapEntries.add(f.map); queue.push(f.map); }
      else if (!SCALARS.has(f.type)) queue.push(f.type);
    }
  }
  // map entries are folded into map<K, V> fields
  const entryInfo = new Map();
  for (const e of mapEntries) {
    const fs_ = messages.get(e) ?? analyze(e, mod);
    messages.delete(e);
    const k = fs_.find((x) => x.number === 1), v = fs_.find((x) => x.number === 2);
    if (!k || !v || fs_.length !== 2) throw new Error('bad map entry ' + e);
    entryInfo.set(e, [k.type, v.type]);
  }
  const typeName = (t) => (GOOGLE[t] ? GOOGLE[t][0] : t);
  const out = [];
  out.push('// Reconstructed from the ts-proto generated code of the client bundle by tools/bundle/gen-proto.mjs.');
  out.push('syntax = "proto3";', '', 'package interview;', '');
  for (const i of [...imports].sort()) out.push(`import "${i}";`);
  out.push('', 'service InterviewService {');
  for (const [m, req, res] of METHODS) {
    const s = mod.InterviewServiceService[m[0].toLowerCase() + m.slice(1)];
    if (!s) throw new Error('no service method ' + m);
    out.push(`  rpc ${m}(${s.requestStream ? 'stream ' : ''}${typeName(req)}) returns (${s.responseStream ? 'stream ' : ''}${typeName(res)});`);
  }
  out.push('}', '');
  for (const [n, fields] of messages) {
    out.push(`message ${n} {`);
    for (const f of fields) {
      const sn = snake(f.name);
      if (camel(sn) !== f.name) throw new Error(`field name does not round-trip: ${n}.${f.name}`);
      if (f.map) { const [k, v] = entryInfo.get(f.map); out.push(`  map<${k}, ${typeName(v)}> ${sn} = ${f.number};`); }
      else out.push(`  ${f.rep ? 'repeated ' : f.opt ? 'optional ' : ''}${typeName(f.type)} ${sn} = ${f.number};`);
    }
    out.push('}', '');
  }
  return out.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outFile = process.argv[2] ?? path.join(repoRoot, 'proto/interview.proto');
  const text = generate(loadBundleModule(PROTO_MODULE));
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, text);
  console.log('wrote', outFile);
}
