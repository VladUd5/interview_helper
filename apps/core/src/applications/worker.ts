import { setTimeout as delay } from 'node:timers/promises';
import pg, { type PoolClient } from 'pg';
import { applicationWorkerPolicy } from '../config.js';
import type { Db } from '../db.js';
import type { Acceptance, Dispatch, Platform } from './adapters/platform.js';
import { recordEvent, transaction, type ApplicationRow, type Status } from './store.js';

type Policy = typeof applicationWorkerPolicy;
export function createApplicationWorkerDb(databaseUrl: string, policy: Policy, onIdleError: () => void): Db {
  const db = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: policy.dbTimeoutMs,
    statement_timeout: policy.dbTimeoutMs,
    idle_in_transaction_session_timeout: policy.dbTimeoutMs,
    query_timeout: policy.dbTimeoutMs + policy.callTimeoutMs,
  });
  // While a client is checked out, pg-pool removes its idle error listener.
  // An abrupt disconnect there also rejects the active query (handled by the loop).
  db.on('connect', (client) => client.on('error', () => {}));
  db.on('error', onIdleError);
  return db;
}

type Stage = 'submit' | 'reconcile';
type Claim = {
  request: Dispatch;
  stage: Stage;
  generation: number;
  ordinal: number;
};

interface Resolution {
  status: Status;
  code: string;
  receipt?: string;
  delayMs?: number;
}

async function changeStatus(client: PoolClient, id: string, status: Status, code: string, receipt?: string) {
  const { rows: [row] } = await client.query<ApplicationRow>(
    'update job_applications set status = $2, receipt = $3, updated_at = clock_timestamp() where id = $1 returning *',
    [id, status, receipt ?? null],
  );
  await recordEvent(client, row!, code);
}

async function lockNext(db: Db, supportsReconciliation: boolean, policy: Policy): Promise<Claim | 'handled' | undefined> {
  return transaction(db, async (client) => {
    // All writers lock the same application before modifying its job or attempts.
    const { rows: [application] } = await client.query<ApplicationRow>(
      `select a.* from application_jobs j join job_applications a on a.id = j.application_id
       join application_accounts p on p.id = a.account_id
       join application_settings s on s.platform = p.platform
       where j.run_at <= now() and (
         (j.lease_until is not null and a.status in ('dispatching', 'unknown'))
         or (j.lease_until is null and s.enabled and (a.status = 'queued' or a.status = 'unknown'))
       )
       order by j.run_at, a.id limit 1 for update of a skip locked`,
    );
    if (!application) return;
    const id = application.id;
    // Refresh the job in a new statement under the application lock. Another worker may
    // have changed a reconciliation lease without changing the application state.
    const { rows: [job] } = await client.query<{ generation: number; leased: boolean }>(
      `select generation, lease_until is not null as leased
       from application_jobs where application_id = $1 and run_at <= clock_timestamp()`, [id],
    );
    if (!job) return;

    if (job.leased) {
      await client.query(
        `update application_attempts set code = 'lease_expired', finished_at = clock_timestamp()
         where application_id = $1 and generation = $2 and finished_at is null`, [id, job.generation],
      );
      await client.query(
        'update application_jobs set lease_until = null, run_at = clock_timestamp() where application_id = $1', [id],
      );
      await changeStatus(client, id, 'unknown', 'lease_expired');
      return 'handled';
    }

    const { rows: [account] } = await client.query<{ external_id: string; enabled: boolean; platform_enabled: boolean }>(
      `select p.external_id, p.enabled, s.enabled as platform_enabled
       from application_accounts p join application_settings s on s.platform = p.platform
       where p.id = $1 and p.owner_id = $2 for share of p, s`, [application.account_id, application.owner_id],
    );
    if (!account?.platform_enabled) return;

    const stage = application.status === 'queued' ? 'submit' : 'reconcile';
    if (stage === 'submit') {
      const access = await client.query(
        `select 1 from users u join allowed_emails e on e.email = u.email where u.id = $1 for share of u, e`,
        [application.owner_id],
      );
      if (!account.enabled || !access.rowCount || application.version !== application.confirmed_version) {
        await client.query("update application_jobs set run_at = 'infinity' where application_id = $1", [id]);
        await changeStatus(client, id, 'cancelled', 'access_unavailable');
        return 'handled';
      }
    }

    const { rows: [count] } = await client.query<{ n: number }>(
      'select count(*)::int as n from application_attempts where application_id = $1 and stage = $2', [id, stage],
    );
    const ordinal = count!.n + 1;
    if (stage === 'reconcile' && (!supportsReconciliation || ordinal > policy.maxReconciliations)) {
      await client.query("update application_jobs set run_at = 'infinity' where application_id = $1", [id]);
      return 'handled';
    }

    const { rows: [claimed] } = await client.query<{ generation: number }>(
      `update application_jobs set generation = generation + 1,
         lease_until = statement_timestamp() + $2 * interval '1 millisecond',
         run_at = statement_timestamp() + $2 * interval '1 millisecond'
       where application_id = $1 returning generation`, [id, policy.leaseMs],
    );
    await client.query('insert into application_attempts (application_id, generation, stage) values ($1,$2,$3)',
      [id, claimed!.generation, stage]);
    if (stage === 'submit') await changeStatus(client, id, 'dispatching', 'dispatch_started');
    return {
      stage, generation: claimed!.generation, ordinal,
      request: { operationId: id, externalAccountId: account.external_id, preview: application.preview },
    };
  });
}

function validAcceptance(request: Dispatch, acceptance?: Acceptance): acceptance is Acceptance {
  return !!acceptance && acceptance.operationId === request.operationId
    && acceptance.externalAccountId === request.externalAccountId
    && typeof acceptance.receipt === 'string' && /^TEST-[0-9a-f-]{36}$/.test(acceptance.receipt);
}

// A timed-out promise cannot write queue state. The fake adapter observes this signal
// and its own database statement/connection deadline; a past-the-deadline acceptance is
// deliberately reconciled instead of being interpreted as a safe retry.
async function withDeadline<T>(ms: number, call: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([call(controller.signal), timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveClaim(claim: Claim, platform: Platform, policy: Policy): Promise<Resolution> {
  const { request, stage, ordinal } = claim;
  if (stage === 'reconcile') {
    const acceptance = await withDeadline(policy.callTimeoutMs, async (signal) => platform.reconcile?.(request, signal));
    if (validAcceptance(request, acceptance)) return { status: 'submitted', code: 'reconciled', receipt: acceptance.receipt };
    return {
      status: 'unknown', code: 'receipt_not_verified',
      ...(ordinal < policy.maxReconciliations ? { delayMs: policy.reconcileDelayMs } : {}),
    };
  }
  const outcome = await withDeadline(policy.callTimeoutMs, (signal) => platform.submit(request, signal));
  if (outcome?.kind === 'accepted' && validAcceptance(request, outcome.acceptance)) {
    return { status: 'submitted', code: 'accepted_by_fake', receipt: outcome.acceptance.receipt };
  }
  if (outcome?.kind === 'rejected') return { status: 'rejected', code: 'rejected_by_fake' };
  if (outcome?.kind === 'not_sent') {
    if (ordinal >= policy.maxSubmissions) return { status: 'failed', code: 'retry_budget_exhausted' };
    return { status: 'queued', code: 'not_sent_retry', delayMs: policy.retryBaseMs * 2 ** (ordinal - 1) };
  }
  return { status: 'unknown', code: 'submission_uncertain', delayMs: policy.reconcileDelayMs };
}

async function finish(db: Db, claim: Claim, result: Resolution): Promise<void> {
  const id = claim.request.operationId;
  const expected = claim.stage === 'submit' ? 'dispatching' : 'unknown';
  await transaction(db, async (client) => {
    const app = await client.query('select 1 from job_applications where id = $1 and status = $2 for update', [id, expected]);
    if (!app.rowCount) return;
    const updated = await client.query(
      `update application_jobs set lease_until = null,
         run_at = case when $3::double precision is null then 'infinity'::timestamptz
                       else clock_timestamp() + $3 * interval '1 millisecond' end
       where application_id = $1 and generation = $2 and lease_until > clock_timestamp()`,
      [id, claim.generation, result.delayMs ?? null],
    );
    if (!updated.rowCount) return;
    await client.query(
      `update application_attempts set code = $3, receipt = $4, finished_at = clock_timestamp()
       where application_id = $1 and generation = $2`, [id, claim.generation, result.code, result.receipt ?? null],
    );
    await changeStatus(client, id, result.status, result.code, result.receipt);
  });
}

/** Handles one due lease, submission or read-only reconciliation. */
export async function processApplication(db: Db, platform: Platform, policy = applicationWorkerPolicy): Promise<boolean> {
  const claim = await lockNext(db, !!platform.reconcile, policy);
  if (!claim) return false;
  if (claim !== 'handled') await finish(db, claim, await resolveClaim(claim, platform, policy));
  return true;
}

export async function runApplicationWorker(
  db: Db, platform: Platform, stop: AbortSignal, policy = applicationWorkerPolicy, onError: () => void,
): Promise<void> {
  while (!stop.aborted) {
    try {
      if (await processApplication(db, platform, policy)) continue;
    } catch {
      if (!stop.aborted) onError();
    }
    await delay(policy.pollMs, undefined, { signal: stop }).catch(() => undefined);
  }
}
