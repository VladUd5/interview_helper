import { CoreError, type Snapshot } from '@ia/shared';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance, RawServerDefault } from 'fastify';
import { z } from 'zod';
import { assertAccountSession, authenticateAccount, bearerToken, inAccountTransaction } from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { buildSnapshot } from './snapshot.js';
import { requireEntitlement, reserveInTransaction, settleInTransaction } from './entitlements.js';

const uuid = z.string().uuid();
const boundedName = z.string().min(1).max(160);
const routeSchema = z.object({
  key: boundedName, provider: boundedName, model: boundedName, kind: z.enum(['speech', 'text', 'vision']),
}).strict();
const meetingScope = z.object({
  userId: uuid, meetingId: uuid, runtimeId: uuid,
  epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
const summaryScope = z.object({ userId: uuid, meetingId: uuid, summaryToken: uuid }).strict();
const scopeSchema = z.union([meetingScope, summaryScope]);
const operationKey = z.string().uuid();
const reserveSchema = z.object({
  scope: scopeSchema, route: routeSchema, operationKey,
  seconds: z.number().int().min(1).max(10).optional(),
}).strict();
const checkSchema = z.object({
  scope: scopeSchema, routes: z.array(routeSchema).max(8).optional(), ticket: uuid.optional(),
}).strict();
const channelUsage = z.object({ started: z.boolean(), bytes: z.number().int().min(0).max(320_000) }).strict()
  .refine(track => track.started || track.bytes === 0);
const settleSchema = z.object({
  userId: uuid, id: uuid, operationKey, used: z.number().int().min(0).max(10),
  providerStarted: z.boolean(),
  audio: z.object({ me: channelUsage, them: channelUsage }).strict().optional(),
  usage: z.object({ in: z.number().int().min(0).max(10_000_000), out: z.number().int().min(0).max(10_000_000) }).strict().optional(),
}).strict();
const deny = (): never => { throw new CoreError('access_denied', 'Доступ или лимит исчерпан'); };

type Scope = z.infer<typeof scopeSchema>;
type Route = z.infer<typeof routeSchema>;
type Queryable = Pick<Db, 'query'>;

function operationPrefix(scope: Scope): string {
  return 'summaryToken' in scope
    ? `summary:${scope.meetingId}:${scope.summaryToken}:`
    : `runtime:${scope.meetingId}:${scope.runtimeId}:${scope.epoch}:`;
}

async function verifyScope(client: Queryable, scope: Scope, now: Date, policyVersion: string): Promise<Snapshot> {
  if ('summaryToken' in scope) {
    const { rows: [row] } = await client.query<{ session_snapshot: Snapshot | null }>(
      `select m.session_snapshot from meetings m join desktop_meeting_summaries s on s.meeting_id=m.id
       where m.id=$1 and m.user_id=$2 and m.state='closed' and s.state='pending'
         and s.lease_token=$3 and s.lease_until > $4 for share of m, s`,
      [scope.meetingId, scope.userId, scope.summaryToken, now]);
    if (!row) return deny();
    return row.session_snapshot ?? buildSnapshot(client, scope.userId, scope.meetingId);
  }
  const { rows: [row] } = await client.query<{ session_snapshot: Snapshot | null }>(
    `select m.session_snapshot from meetings m where m.id=$1 and m.user_id=$2 and m.state='active'
     and m.session_epoch=$3 and m.session_runtime_id=$4
     and exists(select 1 from meeting_permissions p where p.user_id=m.user_id and p.meeting_id=m.id
          and p.session_epoch=m.session_epoch and p.policy_version=$5) for share of m`,
    [scope.meetingId, scope.userId, scope.epoch, scope.runtimeId, policyVersion]);
  if (!row?.session_snapshot?.models) return deny();
  return row.session_snapshot;
}

async function validateRoutes(client: Queryable, snapshot: Snapshot, routes: Route[]): Promise<void> {
  const { speech, text, vision, fast } = snapshot.models;
  const pinned = { speech: [speech], text: [text.primary, ...text.fallbacks, fast], vision: [vision.primary, ...vision.fallbacks] };
  if (routes.some(route => !pinned[route.kind].some(model =>
    model.key === route.key && model.provider === route.provider && model.model === route.model))) deny();
  if (!routes.length) return;
  const result = await client.query(
    `select c.key from catalog_models c join unnest($1::text[],$2::text[],$3::text[],$4::text[])
     as r(key,provider,model,kind) on (c.key,c.provider,c.model,c.kind)=(r.key,r.provider,r.model,r.kind)
     where c.enabled for share of c`,
    [routes.map(r => r.key), routes.map(r => r.provider), routes.map(r => r.model), routes.map(r => r.kind)]);
  if (result.rowCount !== routes.length) deny();
}

export function registerRuntimeUsage<L extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, L>, a: {
  db: Db; jwks(): { keys: object[] }; hasNodeSecret(secret: unknown): boolean; now(): Date;
}): void {
  const { db } = a;
  void app.register(async r => {
    r.addHook('onRequest', (request, reply, done) => {
      reply.header('Cache-Control', 'no-store');
      if (!a.hasNodeSecret(request.headers['x-node-secret'])) {
        return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
      }
      done();
    });
    r.get('/mode', async () => {
      const mode = commercialPolicy(db).mode;
      if (mode === 'commercial') await db.query('select provider_input_tokens from usage_reservations limit 0');
      return { mode, runtimeVersion: 1 };
    });

    async function authorize<T>(scope: Scope, authorization: string | undefined,
      run: (client: Queryable, now: Date) => Promise<T>): Promise<T> {
      if (commercialPolicy(db).mode !== 'commercial') return deny();
      const account = await authenticateAccount(db, a.jwks(), bearerToken(authorization), a.now());
      if (!account || account.user.id !== scope.userId) return deny();
      return inAccountTransaction(db, async client => {
        // Account locks order with revocation and meeting replacement. Re-read time after lock waits.
        await client.query('select 1 from users where id=$1 for update', [scope.userId]);
        const now = a.now();
        await assertAccountSession(db, client, account, now);
        return run(client, now);
      });
    }

    r.post('/check', { bodyLimit: 8192, logLevel: 'warn' }, async req => {
      const { scope, routes = [], ticket } = checkSchema.parse(req.body);
      return authorize(scope, req.headers.authorization, async (client, now) => {
        const plan = await requireEntitlement(db, client, scope.userId, { modelKeys: routes.map(route => route.key), now });
        const snapshot = await verifyScope(client, scope, now, commercialPolicy(db).policyVersion);
        await validateRoutes(client, snapshot, routes);
        const budget = await client.query(
          `select 1 from provider_budget_days where day=($1::timestamptz at time zone 'UTC')::date
           and estimated_micros > $2`, [now, commercialPolicy(db).dailyBudgetMicros]);
        if (budget.rowCount) deny();
        if (ticket) {
          const result = await client.query(
            `select 1 from usage_reservations u join access_grants g on g.id=u.grant_id
             where u.id=$1 and u.user_id=$2 and left(u.operation_key,length($3))=$3
               and u.state='reserved' and u.expires_at > $4 and g.revoked_at is null and g.ends_at > $4
               and g.snapshot->'modelKeys' ? u.model_key`,
            [ticket, scope.userId, operationPrefix(scope), now]);
          if (!result.rowCount) deny();
        }
        if (!plan) return deny();
        return { ok: true };
      });
    });

    r.post('/reserve', { bodyLimit: 4096, logLevel: 'warn' }, async req => {
      const { scope, route, operationKey: op, seconds } = reserveSchema.parse(req.body);
      const kind = route.kind === 'speech' ? 'live_seconds' : route.kind === 'vision' ? 'vision_requests' : 'text_requests';
      if ((kind === 'live_seconds') !== (seconds !== undefined) || ('summaryToken' in scope && kind !== 'text_requests')) return deny();
      return authorize(scope, req.headers.authorization, async (client, now) => {
        const snapshot = await verifyScope(client, scope, now, commercialPolicy(db).policyVersion);
        await validateRoutes(client, snapshot, [route]);
        return reserveInTransaction(db, client, {
          userId: scope.userId, kind, modelKey: route.key, provider: route.provider,
          operationKey: operationPrefix(scope) + op, ...(seconds === undefined ? {} : { units: seconds }),
        }, now);
      });
    });

    // Settlement cannot create provider work; the private operation key allows cleanup after user revocation.
    r.post('/settle', { bodyLimit: 1024, logLevel: 'warn' }, async req => {
      const input = settleSchema.parse(req.body);
      if (commercialPolicy(db).mode !== 'commercial') return deny();
      return inAccountTransaction(db, async client => {
        const { rows: [ticket] } = await client.query<{ kind: string; reserved_units: number; estimated_micros: string; created_at: Date }>(
          `select kind,reserved_units,estimated_micros,created_at from usage_reservations where id=$1 and user_id=$2
           and right(operation_key,37)=':' || $3 and state='reserved' for update`,
          [input.id, input.userId, input.operationKey]);
        if (!ticket) return { ok: true };
        const audio = ticket.kind === 'live_seconds';
        if (audio !== (input.audio !== undefined) || (audio && input.usage)
          || (!input.providerStarted && input.used > 0) || input.used > ticket.reserved_units) return deny();
        if (input.usage) await client.query(
          'update usage_reservations set provider_input_tokens=$2,provider_output_tokens=$3 where id=$1',
          [input.id, input.usage.in, input.usage.out]);
        if (input.audio) {
          const { me, them } = input.audio;
          const channelsStarted = Number(me.started) + Number(them.started);
          const seconds = Math.ceil(Math.max(me.bytes, them.bytes) / 32_000);
          if (input.providerStarted !== (channelsStarted > 0) || seconds !== input.used) return deny();
          // A socket can bill wall time, including silence. Reimburse only channels never opened;
          // the user is billed once for the shared PCM duration, not the sum of both inputs.
          const refund = Number(ticket.estimated_micros) / 2 * (2 - channelsStarted);
          await client.query(
            `update usage_reservations set state=$2,settled_units=$3,updated_at=now(),
             estimated_micros=estimated_micros-$4,audio_me_bytes=$5,audio_them_bytes=$6
             where id=$1`,
            [input.id, channelsStarted ? 'settled' : 'released', seconds, refund, me.bytes, them.bytes]);
          if (refund > 0) await client.query(
            `update provider_budget_days set estimated_micros=estimated_micros-$2
             where day=($1::timestamptz at time zone 'UTC')::date`, [ticket.created_at, refund]);
        } else {
          await settleInTransaction(client, input.userId, input.id, input.used);
        }
        return { ok: true };
      });
    });
  }, { prefix: '/internal/runtime' });
}
