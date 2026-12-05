import { randomUUID } from 'node:crypto';
import type { Db } from '../../db.js';
import { DEMO_LOST_RECEIPT, DEMO_REJECTED, DEMO_RETRY, demoVacancy } from './catalog.js';
import type { Acceptance, Operation, Platform } from './platform.js';

export function fakePlatform(db: Db, afterAcceptance?: (operation: Operation, signal: AbortSignal) => Promise<void>): Platform & Required<Pick<Platform, 'reconcile'>> {
  async function reconcile({ operationId, externalAccountId }: Operation, signal: AbortSignal) {
    signal.throwIfAborted();
    const { rows: [row] } = await db.query<{ receipt: string }>(
      'select receipt from fake_application_receipts where operation_id = $1 and external_account_id = $2',
      [operationId, externalAccountId],
    );
    signal.throwIfAborted();
    if (row) return { operationId, externalAccountId, receipt: row.receipt };
  }

  return {
    reconcile,
    async submit({ operationId, externalAccountId, preview }, signal) {
      signal.throwIfAborted();
      const vacancy = preview.vacancy.id;
      if (!demoVacancy(vacancy) || vacancy === DEMO_REJECTED) return { kind: 'rejected' };
      if (vacancy === DEMO_RETRY) return { kind: 'not_sent' };

      const { rows: [row] } = await db.query<{ receipt: string }>(
        `insert into fake_application_receipts (operation_id, external_account_id, receipt)
         values ($1,$2,$3) on conflict (operation_id) do nothing returning receipt`,
        [operationId, externalAccountId, `TEST-${randomUUID()}`],
      );
      const operation = { operationId, externalAccountId };
      if (row) await afterAcceptance?.(operation, signal);
      signal.throwIfAborted();
      if (vacancy === DEMO_LOST_RECEIPT) return { kind: 'unknown' };
      const acceptance: Acceptance | undefined = row ? { ...operation, receipt: row.receipt } : await reconcile(operation, signal);
      return acceptance ? { kind: 'accepted', acceptance } : { kind: 'unknown' };
    },
  };
}
