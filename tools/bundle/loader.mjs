// Loads individual webpack modules out of the pretty-printed client bundle.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const PROTO_MODULE = 88680;
export const GRPC_MODULE = 646;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function bundlePath() {
  return path.resolve(repoRoot, process.env.GHOSTGPT_MAIN_JS || '../ghostgpt/reference/0.0.82/main.pretty.js');
}

export function bundleAvailable() {
  return fs.existsSync(bundlePath());
}

const HEADER = /^      (\d+(?:e\d+)?): ?(?:function|\(|\w+ =>)/;
let lines = null;
let index = null;
const cache = new Map();

function buildIndex() {
  if (index) return;
  lines = fs.readFileSync(bundlePath(), 'utf8').split('\n');
  index = new Map();
  let prev = null;
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER.exec(lines[i]);
    if (!m) continue;
    if (prev) prev.end = i;
    prev = { start: i, end: lines.length };
    index.set(String(Number(m[1])), prev);
  }
}

function moduleText(range) {
  let text = lines.slice(range.start, range.end).join('\n').replace(/^\s*[\de]+:\s*/, '').trimEnd();
  text = text.replace(/,$/, '');
  return text;
}

function compile(id, range) {
  let text = moduleText(range);
  try {
    return vm.runInThisContext('(' + text + ')', { filename: 'bundle-' + id + '.js' });
  } catch (e) {
    // the last module of the table may carry the table's closing text: cut trailing lines until it parses
    const parts = text.split('\n');
    while (parts.length > 1) {
      parts.pop();
      const t = parts.join('\n').replace(/,\s*$/, '');
      try { return vm.runInThisContext('(' + t + ')', { filename: 'bundle-' + id + '.js' }); } catch { /* keep trimming */ }
    }
    throw e;
  }
}

function req(id) {
  return loadBundleModule(Number(id));
}
req.d = (e, defs) => {
  for (const k in defs) if (!Object.prototype.hasOwnProperty.call(e, k)) Object.defineProperty(e, k, { enumerable: true, get: defs[k] });
};
req.r = (e) => { Object.defineProperty(e, '__esModule', { value: true }); };
req.o = (o, p) => Object.prototype.hasOwnProperty.call(o, p);
req.n = (m) => {
  const g = m && m.__esModule ? () => m.default : () => m;
  req.d(g, { a: g });
  return g;
};

export function loadBundleModule(id) {
  const key = String(id);
  const hit = cache.get(key);
  if (hit) return hit.exports;
  if (!bundleAvailable()) throw new Error('client bundle not found at ' + bundlePath());
  buildIndex();
  const range = index.get(key);
  if (!range) throw new Error('no webpack module ' + key);
  if (!globalThis.require) globalThis.require = createRequire(import.meta.url);
  const mod = { exports: {} };
  cache.set(key, mod);
  const fn = compile(key, range);
  fn.call(mod.exports, mod, mod.exports, req);
  return mod.exports;
}
