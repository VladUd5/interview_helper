import { isRecord, jsonRecord, readSmallFile, ReleaseError } from './manifest.mjs';

const MAX_EVIDENCE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MIN_TURNS = 30;
const MIN_SUCCESS_PERCENT = 95;
const SPEECH_P95_MAX_MS = 3000;
const TEXT_P95_MAX_MS = 10000;
const ROUTE_KINDS = ['speech-microphone', 'speech-system', 'text', 'vision', 'review', 'practice'];
const NATIVE_CHECKS = [
  'freshInstall', 'upgrade', 'uninstallReinstall', 'loginRecovery', 'audioPermissions', 'dualChannel',
  'screenshotAuthorization', 'startEndHistoryExport', 'providerFailureUi',
];

function allTrue(value, fields) {
  return fields.every((field) => value[field] === true);
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function identifier(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

function routeInventory(routes) {
  return Array.isArray(routes) && routes.length > 0 && routes.every(identifier) && new Set(routes).size === routes.length;
}

function routeMeasurement(route) {
  if (!isRecord(route) || !identifier(route.id) || !ROUTE_KINDS.includes(route.kind)
      || !positiveInteger(route.samples) || route.samples < MIN_TURNS
      || !positiveInteger(route.coldSamples) || !positiveInteger(route.warmSamples)
      || route.coldSamples + route.warmSamples !== route.samples
      || !Number.isSafeInteger(route.errorCount) || route.errorCount < 0 || route.errorCount > route.samples
      || (route.samples - route.errorCount) / route.samples < MIN_SUCCESS_PERCENT / 100
      || !Number.isFinite(route.p95Ms) || route.p95Ms <= 0) return false;
  if (route.kind.startsWith('speech-')) return route.p95Ms <= SPEECH_P95_MAX_MS;
  if (route.kind === 'text') return route.p95Ms <= TEXT_P95_MAX_MS;
  return true;
}

function providerSmoke(value, provider) {
  if (!Array.isArray(value.routes) || !value.routes.every(routeMeasurement)
      || !routeInventory(provider?.enabledRoutes)) return false;
  const measured = value.routes.map((route) => route.id);
  return routeInventory(measured) && measured.length === provider.enabledRoutes.length
    && provider.enabledRoutes.every((id) => measured.includes(id))
    && ROUTE_KINDS.every((kind) => value.routes.some((route) => route.kind === kind));
}

function native(value) {
  return typeof value.os === 'string' && value.os.trim().length > 0 && value.os.length <= 128
    && value.arch === 'x64' && allTrue(value, NATIVE_CHECKS)
    && value.baseline === '0.1.15';
}

const GATES = {
  database: (m) => allTrue(m, ['freshInstall', 'upgrade', 'pgvector', 'migrations']),
  'backup-restore': (m) => allTrue(m, ['isolated', 'database', 'files'])
    && positiveInteger(m.sampledRecords) && m.mismatches === 0,
  'queue-recovery': (m) => m.bounded === true && positiveInteger(m.recoveredJobs) && m.lostJobs === 0,
  proxy: (m) => allTrue(m, ['tls', 'requestLimits']),
  secrets: (m) => allTrue(m, ['permissionCheck', 'rotation']),
  'provider-config': (m) => allTrue(m, ['approved', 'noTestProviders', 'costBudget']) && routeInventory(m.enabledRoutes),
  'provider-smoke': providerSmoke,
  worker: (m) => allTrue(m, ['compatible', 'actualReviewModel', 'actualPracticeModel']),
  smtp: (m) => m.delivered === true,
  payment: (m) => allTrue(m, ['merchantVerified', 'sandboxCharge', 'sandboxRefund'])
    && (m.liveRequired === false || allTrue(m, ['liveRequired', 'liveCharge', 'liveRefund'])),
  staging: (m) => allTrue(m, ['deployment', 'rollback', 'downloadsMatch']),
  operator: (m) => allTrue(m, ['market', 'merchant', 'pricing', 'legal', 'retention', 'refund', 'receipts', 'support', 'slo']),
  'native-linux': native,
};

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const normalized = new Date(time).toISOString();
  return (value === normalized || value === normalized.replace('.000Z', 'Z')) ? time : NaN;
}

export async function readEvidence(evidencePath) {
  if (!evidencePath) throw new ReleaseError('EVIDENCE_MISSING');
  return jsonRecord(await readSmallFile(evidencePath, 256 * 1024, 'EVIDENCE_MISSING', 'EVIDENCE_INVALID'), 'EVIDENCE_INVALID');
}

export function evidenceFailures(evidence, manifest, { now, test }) {
  return validateEvidence(evidence, manifest, now, test, Object.keys(GATES));
}

export function nativeEvidenceFailures(evidence, manifest, now) {
  return validateEvidence(evidence, manifest, now, false, ['native-linux']);
}

function validateEvidence(evidence, manifest, now, test, gates) {
  if (evidence.schemaVersion !== 1 || !isRecord(evidence.checks) || !isRecord(evidence.artifacts)) {
    return ['EVIDENCE_INVALID'];
  }
  if (evidence.environment !== (test ? 'test' : 'staging')) return ['EVIDENCE_ENVIRONMENT_INVALID'];

  const failures = [];
  if (evidence.commit !== manifest.commit) failures.push('EVIDENCE_COMMIT_MISMATCH');
  for (const artifact of manifest.artifacts) {
    if (evidence.artifacts[artifact.platform] !== artifact.sha256) {
      failures.push(`EVIDENCE_ARTIFACT_MISMATCH:${artifact.platform}`);
    }
  }

  for (const gate of gates) {
    const validate = GATES[gate];
    const check = evidence.checks[gate];
    if (!isRecord(check)) {
      failures.push(`EVIDENCE_MISSING:${gate}`);
      continue;
    }
    const measuredAt = timestamp(check.date);
    if (check.status !== 'pass') failures.push(`EVIDENCE_FAILED:${gate}`);
    if (!Number.isFinite(measuredAt) || measuredAt > now.getTime() || now.getTime() - measuredAt > MAX_EVIDENCE_AGE_MS) {
      failures.push(`EVIDENCE_STALE:${gate}`);
    }
    if (!identifier(check.reference) || !isRecord(check.measurements)
        || !validate(check.measurements, evidence.checks['provider-config']?.measurements)) {
      failures.push(`EVIDENCE_MEASUREMENTS_INVALID:${gate}`);
    }
  }
  return failures;
}
