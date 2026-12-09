import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { request } from 'undici';
import { parse, stringify } from 'yaml';
import { repoRoot } from '../config.js';
import { RUB_ROUTES, resolveRubRoute, type RubRoute } from './rub-routes.js';
import type { TextProvider } from './text.js';

type Kind = 'text' | 'vision';
type Inventory = Record<Kind, Record<string, Partial<Record<RubRoute | 'missing', string>>>>;
interface Listing {
  id?: string;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  input_modalities?: string[];
  output_modalities?: string[];
}

export interface DiscoveryCandidate {
  provider: RubRoute;
  id: string;
  status: string;
}

export interface DiscoveryEntry {
  identity: string;
  candidates: DiscoveryCandidate[];
  missing?: string;
}

export interface DiscoveryResult {
  mode: 'offline-inventory' | 'authenticated-discovery-no-inference';
  providers: Record<RubRoute, { status: string; apiRttMs: number | null }>;
  referenceCoverage: { total: number; withExactMapping: number; listedWithCapability: number };
  text: DiscoveryEntry[];
  vision: DiscoveryEntry[];
}

export interface CandidateProbeEvidence {
  provider: RubRoute;
  kind: Kind;
  identity: string;
  exactModelId: string;
  authenticated: boolean;
  streamedNonEmpty: boolean;
  syntheticImagePassed?: boolean;
  measuredTtftMs?: number;
  measuredFirstTokenDeadlineMs?: number;
  blocker?: string;
}

export interface CandidateCatalogEntry {
  key: string;
  kind: 'speech' | 'text' | 'vision';
  provider: string;
  model: string;
  title: string;
  features: string[];
  reasoning?: 'off' | 'low' | 'medium' | 'high';
  firstTokenDeadlineMs?: number;
  fallbacks?: string[];
  operatorVerified?: boolean;
  enabled: boolean;
}

export interface CandidateCatalogArtifact {
  defaults: { speech: string; text: string; vision: string; fast: string };
  models: CandidateCatalogEntry[];
  unverifiedRoutes: {
    provider: RubRoute;
    kind: Kind;
    identity: string;
    exactModelId: string;
    status: string;
    blocker: string;
  }[];
  missingIdentities: { kind: Kind; identity: string; reason: string }[];
}

/** Deterministic 1x1 transparent PNG used only for synthetic vision capability probes (zero user data). */
export const SYNTHETIC_VISION_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export async function readInventory(): Promise<Inventory> {
  return parse(await readFile(resolve(repoRoot(), 'config/model-candidates.yaml'), 'utf8')) as Inventory;
}

const MAX_MODELS_BYTES = 2 * 1024 * 1024;
const DEFAULT_CANDIDATE_DEADLINE_MS = 10_000;
const PROVIDER_LABELS: Record<RubRoute, string> = {
  getapi: 'GetAPI',
  polza: 'Polza',
  'getapi-ru': 'GetAPI.ru',
};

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

export async function discoverModels(env: NodeJS.ProcessEnv, offline: boolean): Promise<DiscoveryResult> {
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
  const describe = (kind: Kind): DiscoveryEntry[] => Object.entries(inventory[kind]).map(([identity, mapping]) => {
    const candidates = routes.flatMap((provider): DiscoveryCandidate[] => {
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
    return { identity, candidates, ...(mapping.missing ? { missing: mapping.missing } : {}) };
  });
  const text = describe('text');
  return {
    mode: offline ? 'offline-inventory' : 'authenticated-discovery-no-inference',
    providers: Object.fromEntries(routes.map((provider) => {
      const { status, rttMs } = result.get(provider)!;
      return [provider, { status, apiRttMs: rttMs ?? null }];
    })) as Record<RubRoute, { status: string; apiRttMs: number | null }>,
    referenceCoverage: { total: text.length, withExactMapping: text.filter((entry) => entry.candidates.length).length,
      listedWithCapability: text.filter((entry) => entry.candidates.some((row) => row.status === 'listed-capability')).length },
    text, vision: describe('vision'),
  };
}

/** Only authenticated exact-ID probes with real streamed nonempty output (+ synthetic image for vision) qualify. */
export function isOperatorVerifiedEvidence(
  evidence: CandidateProbeEvidence | undefined,
  expected: { provider: RubRoute; kind: Kind; exactModelId: string },
): boolean {
  if (!evidence) return false;
  if (!evidence.authenticated || !evidence.streamedNonEmpty) return false;
  if (evidence.provider !== expected.provider || evidence.kind !== expected.kind) return false;
  if (evidence.exactModelId !== expected.exactModelId) return false;
  if (expected.kind === 'vision' && evidence.syntheticImagePassed !== true) return false;
  return true;
}

/** Authenticated exact-ID streaming probe (text or synthetic vision image). Never counts reasoning-only output. */
export async function probeCandidateRoute(args: {
  provider: RubRoute;
  kind: Kind;
  identity: string;
  exactModelId: string;
  authenticated: boolean;
  textProvider: TextProvider;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CandidateProbeEvidence> {
  if (!args.authenticated) {
    return {
      provider: args.provider, kind: args.kind, identity: args.identity, exactModelId: args.exactModelId,
      authenticated: false, streamedNonEmpty: false,
      ...(args.kind === 'vision' ? { syntheticImagePassed: false } : {}),
      blocker: 'unauthenticated',
    };
  }
  const ac = new AbortController();
  const timeoutMs = args.timeoutMs ?? 10_000;
  const timer = setTimeout(() => ac.abort(new Error('probe-timeout')), timeoutMs);
  timer.unref();
  const signal = args.signal ? AbortSignal.any([args.signal, ac.signal]) : ac.signal;
  const startedAt = performance.now();
  let firstVisibleAt: number | undefined;
  let visibleText = '';
  try {
    const parts = args.kind === 'vision'
      ? [
          { type: 'text' as const, text: 'Reply with OK if you can read this synthetic test image.' },
          { type: 'image' as const, mime: 'image/png' as const, data: SYNTHETIC_VISION_PNG },
        ]
      : [{ type: 'text' as const, text: 'Reply with OK.' }];
    for await (const event of args.textProvider.stream({
      model: args.exactModelId,
      reasoning: 'off',
      system: 'Reply concisely in plain text.',
      maxTokens: 16,
      messages: [{ role: 'user', parts }],
      signal,
    })) {
      if (event.type !== 'delta') continue;
      if (firstVisibleAt === undefined && !event.text.trim()) continue;
      firstVisibleAt ??= performance.now();
      visibleText += event.text;
    }
    const streamedNonEmpty = firstVisibleAt !== undefined && visibleText.trim().length > 0;
    const measuredTtftMs = firstVisibleAt === undefined ? undefined : Math.max(0, Math.round(firstVisibleAt - startedAt));
    const measuredFirstTokenDeadlineMs = measuredTtftMs === undefined
      ? undefined
      : Math.max(3_000, Math.min(20_000, Math.ceil(measuredTtftMs * 2)));
    return {
      provider: args.provider, kind: args.kind, identity: args.identity, exactModelId: args.exactModelId,
      authenticated: true, streamedNonEmpty,
      ...(args.kind === 'vision' ? { syntheticImagePassed: streamedNonEmpty } : {}),
      ...(measuredTtftMs !== undefined ? { measuredTtftMs } : {}),
      ...(measuredFirstTokenDeadlineMs !== undefined ? { measuredFirstTokenDeadlineMs } : {}),
      ...(!streamedNonEmpty ? { blocker: 'empty-visible-stream' } : {}),
    };
  } catch {
    return {
      provider: args.provider, kind: args.kind, identity: args.identity, exactModelId: args.exactModelId,
      authenticated: true, streamedNonEmpty: false,
      ...(args.kind === 'vision' ? { syntheticImagePassed: false } : {}),
      blocker: ac.signal.aborted ? 'probe-timeout' : 'probe-failed',
    };
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

function candidateKey(provider: RubRoute, kind: Kind, identity: string): string {
  const slug = identity.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return kind === 'vision' ? `${provider}-vision-${slug}` : `${provider}-${slug}`;
}

function candidateTitle(provider: RubRoute, kind: Kind, identity: string, verified: boolean): string {
  const suffix = kind === 'vision'
    ? verified ? ' (скриншоты)' : ' (скриншоты, не проверено)'
    : verified ? '' : ' (не проверено)';
  return `${identity} · ${PROVIDER_LABELS[provider]}${suffix}`;
}

export async function readBaseNexaraCatalog(): Promise<{
  defaults: CandidateCatalogArtifact['defaults'];
  models: CandidateCatalogEntry[];
}> {
  const raw = parse(await readFile(resolve(repoRoot(), 'config/catalog.nexara.yaml'), 'utf8')) as {
    defaults: CandidateCatalogArtifact['defaults'];
    models: Partial<CandidateCatalogEntry>[];
  };
  return {
    defaults: { ...raw.defaults },
    models: raw.models.map((m) => ({
      key: m.key!,
      kind: m.kind!,
      provider: m.provider!,
      model: m.model!,
      title: m.title!,
      features: [...(m.features ?? [])],
      ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
      ...(m.firstTokenDeadlineMs !== undefined ? { firstTokenDeadlineMs: m.firstTokenDeadlineMs } : {}),
      ...(m.fallbacks?.length ? { fallbacks: [...m.fallbacks] } : {}),
      ...(m.operatorVerified !== undefined ? { operatorVerified: m.operatorVerified } : {}),
      enabled: m.enabled ?? true,
    })),
  };
}

/**
 * Builds an operator-reviewable local candidate catalog preserving Nexara/GetAPI defaults,
 * exact provider IDs, independent text/vision kinds, and strict operator-verified gating.
 * Candidate routes are never auto-enabled.
 */
export async function buildCandidateCatalog(
  discovery: DiscoveryResult,
  options?: {
    baseCatalog?: { defaults: CandidateCatalogArtifact['defaults']; models: CandidateCatalogEntry[] };
    evidence?: CandidateProbeEvidence[];
  },
): Promise<CandidateCatalogArtifact> {
  const base = options?.baseCatalog ?? await readBaseNexaraCatalog();
  const models: CandidateCatalogEntry[] = base.models.map((m) => ({
    ...m,
    features: [...m.features],
    ...(m.fallbacks ? { fallbacks: [...m.fallbacks] } : {}),
  }));
  const evidenceMap = new Map<string, CandidateProbeEvidence>();
  for (const item of options?.evidence ?? []) {
    evidenceMap.set(`${item.kind}:${item.provider}:${item.exactModelId}`, item);
  }
  const unverifiedRoutes: CandidateCatalogArtifact['unverifiedRoutes'] = [];
  const missingIdentities: CandidateCatalogArtifact['missingIdentities'] = [];

  for (const kind of ['text', 'vision'] as const) {
    for (const entry of discovery[kind]) {
      if (entry.missing) {
        missingIdentities.push({ kind, identity: entry.identity, reason: entry.missing });
      }
      for (const candidate of entry.candidates) {
        const evidence = evidenceMap.get(`${kind}:${candidate.provider}:${candidate.id}`);
        const verified = isOperatorVerifiedEvidence(evidence, {
          provider: candidate.provider, kind, exactModelId: candidate.id,
        });
        const existing = models.find(
          (m) => m.kind === kind && m.provider === candidate.provider && m.model === candidate.id,
        );
        if (existing) {
          if (verified) {
            existing.operatorVerified = true;
            if (!existing.features.includes('operator-verified')) existing.features.push('operator-verified');
            if (evidence?.measuredFirstTokenDeadlineMs !== undefined) {
              existing.firstTokenDeadlineMs = evidence.measuredFirstTokenDeadlineMs;
            }
          } else if (!existing.enabled) {
            existing.operatorVerified = false;
            existing.features = existing.features.filter((f) => f !== 'operator-verified');
            unverifiedRoutes.push({
              provider: candidate.provider, kind, identity: entry.identity, exactModelId: candidate.id,
              status: candidate.status, blocker: evidence?.blocker ?? (candidate.status === 'listed-capability' ? 'probe-not-run' : candidate.status),
            });
          }
          continue;
        }
        const features = kind === 'vision' ? ['streaming', 'vision'] : ['streaming'];
        if (verified) features.push('operator-verified');
        const key = candidateKey(candidate.provider, kind, entry.identity);
        models.push({
          key,
          kind,
          provider: candidate.provider,
          model: candidate.id,
          title: candidateTitle(candidate.provider, kind, entry.identity, verified),
          features,
          reasoning: 'off',
          firstTokenDeadlineMs: evidence?.measuredFirstTokenDeadlineMs ?? DEFAULT_CANDIDATE_DEADLINE_MS,
          operatorVerified: verified,
          enabled: false,
        });
        if (!verified) {
          unverifiedRoutes.push({
            provider: candidate.provider, kind, identity: entry.identity, exactModelId: candidate.id,
            status: candidate.status, blocker: evidence?.blocker ?? (candidate.status === 'listed-capability' ? 'probe-not-run' : candidate.status),
          });
        }
      }
    }
  }

  return { defaults: { ...base.defaults }, models, unverifiedRoutes, missingIdentities };
}

export function renderCandidateCatalogYaml(artifact: CandidateCatalogArtifact): string {
  const header = [
    '# Operator-reviewable candidate catalog generated by model-discovery.',
    '# Candidate routes are NEVER auto-enabled; review exact provider IDs and',
    '# mark operator-verified only after authenticated streaming (+ synthetic image for vision) probes.',
    `# Unverified candidate routes: ${artifact.unverifiedRoutes.length}; missing inventory identities: ${artifact.missingIdentities.length}.`,
  ];
  for (const item of artifact.missingIdentities) {
    header.push(`# Missing [${item.kind}] ${item.identity}: ${item.reason}`);
  }
  const body = stringify({ defaults: artifact.defaults, models: artifact.models }, { lineWidth: 120 });
  return `${header.join('\n')}\n${body}`;
}

export async function writeCandidateCatalogArtifact(
  discovery: DiscoveryResult,
  options?: {
    outPath?: string;
    evidence?: CandidateProbeEvidence[];
    baseCatalog?: { defaults: CandidateCatalogArtifact['defaults']; models: CandidateCatalogEntry[] };
  },
): Promise<{ path: string; artifact: CandidateCatalogArtifact; yaml: string }> {
  const artifact = await buildCandidateCatalog(discovery, {
    ...(options?.baseCatalog ? { baseCatalog: options.baseCatalog } : {}),
    ...(options?.evidence ? { evidence: options.evidence } : {}),
  });
  const yaml = renderCandidateCatalogYaml(artifact);
  const outPath = resolve(options?.outPath ?? resolve(repoRoot(), 'artifacts/model-benchmarks/catalog.candidate.yaml'));
  await mkdir(dirname(outPath), { recursive: true, mode: 0o700 });
  await writeFile(outPath, yaml, { mode: 0o600 });
  return { path: outPath, artifact, yaml };
}
