import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { request } from 'undici';
import { parse } from 'yaml';
import { repoRoot } from '../config.js';
import { RUB_ROUTES, resolveRubRoute, type RubRoute } from './rub-routes.js';

type Kind = 'text' | 'vision';
type Inventory = Record<Kind, Record<string, Partial<Record<RubRoute | 'missing', string>>>>;
interface Listing {
  id?: string;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  input_modalities?: string[];
  output_modalities?: string[];
}

export async function readInventory(): Promise<Inventory> {
  return parse(await readFile(resolve(repoRoot(), 'config/model-candidates.yaml'), 'utf8')) as Inventory;
}

const MAX_MODELS_BYTES = 2 * 1024 * 1024;

export async function listUpstream(baseUrl: string, key: string): Promise<{ models?: Listing[]; status: string; rttMs?: number }> {
  const start = performance.now();
  try {
    const res = await request(`${baseUrl}/models`, {
      method: 'GET', signal: AbortSignal.timeout(3_000), headers: { authorization: `Bearer ${key}` },
    });
    if (res.statusCode !== 200) {
      res.body.once('error', () => {}).destroy();
      return { status: `http-${res.statusCode}` };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_MODELS_BYTES) { res.body.once('error', () => {}).destroy(); return { status: 'response-too-large' }; }
      chunks.push(buffer);
    }
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const models = (payload as { data?: unknown } | null)?.data;
    if (!Array.isArray(models)) return { status: 'invalid-response' };
    return { status: 'listed', models: models.filter((item): item is Listing => typeof item?.id === 'string'),
      rttMs: Math.round(performance.now() - start) };
  } catch {
    return { status: 'request-failed' };
  }
}

export async function discoverModels(env: NodeJS.ProcessEnv, offline: boolean) {
  const inventory = await readInventory();
  const routes = Object.keys(RUB_ROUTES) as RubRoute[];
  const result = new Map<RubRoute, Awaited<ReturnType<typeof listUpstream>>>();
  for (const provider of routes) {
    const { env: id } = RUB_ROUTES[provider];
    const key = env[`PROVIDER_${id}_KEY`]?.trim();
    if (offline || !key) {
      result.set(provider, { status: offline ? 'offline' : 'not-configured' });
      continue;
    }
    try {
      const endpoint = resolveRubRoute(provider, env[`PROVIDER_${id}_URL`]?.trim(), env.NODE_ENV === 'production');
      result.set(provider, await listUpstream(endpoint, key));
    } catch {
      result.set(provider, { status: 'endpoint-rejected' });
    }
  }
  const describe = (kind: Kind) => Object.entries(inventory[kind]).map(([identity, mapping]) => {
    const candidates = routes.flatMap((provider) => {
      const id = mapping[provider];
      if (!id) return [];
      const { models, status } = result.get(provider)!;
      const model = models?.find((item) => item.id === id);
      const input = model?.architecture?.input_modalities ?? model?.input_modalities;
      const output = model?.architecture?.output_modalities ?? model?.output_modalities;
      const inputType = kind === 'vision' ? 'image' : 'text';
      const advertised = Array.isArray(input) && Array.isArray(output);
      return [{ provider, id, status: !models ? status : !model ? 'missing-upstream' : !advertised ? 'unknown-capability'
        : input.includes(inputType) && output.includes('text') ? 'listed-capability' : 'unsupported-capability' }];
    });
    return { identity, candidates, missing: mapping.missing };
  });
  const text = describe('text');
  return {
    mode: offline ? 'offline-inventory' : 'authenticated-discovery-no-inference',
    providers: Object.fromEntries(routes.map((provider) => {
      const { status, rttMs } = result.get(provider)!;
      return [provider, { status, apiRttMs: rttMs ?? null }];
    })),
    referenceCoverage: { total: text.length, withExactMapping: text.filter((entry) => entry.candidates.length).length,
      listedWithCapability: text.filter((entry) => entry.candidates.some((row) => row.status === 'listed-capability')).length },
    text, vision: describe('vision'),
  };
}
