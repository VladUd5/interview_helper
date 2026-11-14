import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const TIMEOUT_MS = 15_000;

/** Names of text and vision entries that are absent from the provider's model list; throws when a list cannot be read. */
export async function findMissing(file: string, env: NodeJS.ProcessEnv, fetchFn: typeof fetch = fetch): Promise<string[]> {
  const catalog = parse(fs.readFileSync(file, 'utf8')) as { models: { kind: string; provider: string; model: string }[] };
  const byProvider = new Map<string, string[]>();
  for (const m of catalog.models) {
    if (m.kind === 'speech') continue;
    byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m.model]);
  }
  const missing: string[] = [];
  for (const [provider, models] of byProvider) {
    const id = provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const baseUrl = env[`PROVIDER_${id}_URL`]?.trim();
    if (!baseUrl) throw new Error(`PROVIDER_${id}_URL is not set`);
    const key = env[`PROVIDER_${id}_KEY`]?.trim();
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Model list of ${provider} answered with status ${res.status}`);
    const listed = new Set(((await res.json()) as { data: { id: string }[] }).data.map((x) => x.id));
    for (const name of models) if (!listed.has(name)) missing.push(`${provider}/${name}`);
  }
  return missing;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) { console.error('usage: check-catalog.ts <catalog.yaml>'); process.exit(2); }
  findMissing(file, process.env).then((missing) => {
    if (missing.length) { console.error(`Missing from the model list\n${missing.join('\n')}`); process.exit(1); }
    console.log('All text and vision models are in the model list');
  }, (e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); });
}
