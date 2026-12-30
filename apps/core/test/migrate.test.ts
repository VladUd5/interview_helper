import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { insertContext, insertUser, TEST_URL, testDb } from './helpers/db.js';

const throughK6 = ['001_init.sql', '002_documents.sql', '003_meeting_reviews.sql'];
const afterK6 = ['004_applications.sql', '005_desktop_sessions.sql', '006_desktop_resume.sql', '007_desktop_history.sql', '008_evidence_reviews.sql',
  '009_live_ttft.sql', '010_provider_transport.sql', '011_speech_latency.sql', '012_semantic_rag.sql', '013_evidence_review_v2.sql', '014_desktop_browser_handoff.sql',
  '015_account_access.sql', '016_commercial_release.sql', '017_practice.sql', '018_account_data.sql',
  '019_runtime_usage.sql', '020_meeting_permissions.sql', '021_worker_usage.sql',
  '022_perf_indexes_and_triggers.sql', '023_dual_answer_default_and_fast_model.sql',
  '024_provider_transport_openrouter_nexara.sql', '025_user_reasoning_effort.sql',
  '026_documents_docx_and_error.sql', '027_hh_automation.sql'];

describe('migrate', () => {
  let db: Db;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ db, drop } = await testDb());
  });
  afterAll(async () => {
    await drop();
  });

  it('миграции применяются один раз', async () => {
    const schema = `t_once_${Date.now()}`;
    const admin = new pg.Client({ connectionString: TEST_URL });
    await admin.connect();
    await admin.query(`create schema ${schema}`);
    const d = createDb(TEST_URL, schema);
    try {
      expect(await migrate(d)).toEqual([...throughK6, ...afterK6]);
      expect(await migrate(d)).toEqual([]);
    } finally {
      await d.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    }
  });

  it('обновляет БД после К6, сохраняя существующие данные', async () => {
    const schema = 't_k6_' + randomUUID().replaceAll('-', '');
    await db.query(`create schema ${schema}`);
    const previous = createDb(TEST_URL, schema);
    try {
      await previous.query('create table schema_migrations (name text primary key, applied_at timestamptz not null default now())');
      for (const name of throughK6) {
        await previous.query(readFileSync(new URL('../src/migrations/' + name, import.meta.url), 'utf8'));
        await previous.query('insert into schema_migrations (name) values ($1)', [name]);
      }
      const id = await insertUser(previous, 'existing');
      const context = await insertContext(previous, 'existing');
      expect(await migrate(previous)).toEqual(afterK6);
      expect(await migrate(previous)).toEqual([]);
      expect((await previous.query('select user_id from contexts where id = $1', [context])).rows).toEqual([{ user_id: id }]);
    } finally {
      await previous.end();
      await db.query(`drop schema ${schema} cascade`);
    }
  });

  it('созданы все таблицы', async () => {
    const { rows } = await db.query(
      'select table_name from information_schema.tables where table_schema = current_schema()',
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([
      'access_grants', 'account_access', 'account_credentials', 'account_sessions', 'auth_rate_buckets',
      'billing_orders', 'billing_refunds', 'commercial_plans', 'provider_budget_days', 'usage_reservations',
      'job_goals', 'practice_sessions', 'practice_turns', 'practice_jobs', 'practice_worker_heartbeats',
      'meeting_permissions', 'next_meeting_goals', 'evidence_review_provider_calls',
      'account_deletion_jobs', 'erased_account_payments', 'erased_fake_application_operations',
      'allowed_emails', 'app_defaults', 'application_accounts', 'application_attempts',
      'application_confirm_keys', 'application_events', 'application_jobs', 'application_resumes',
      'application_settings', 'catalog_models', 'contexts', 'desktop_auth_handoffs', 'desktop_history_file_deletions',
      'desktop_meeting_summaries', 'desktop_session_operations',
      'document_fragment_embeddings', 'document_fragments', 'documents', 'embedding_usage_daily',
      'evidence_review_chunks', 'evidence_review_jobs', 'fake_application_receipts', 'files',
      'hh_actions_log', 'hh_autopilot_settings', 'hh_daily_counters', 'hh_jobs', 'hh_sessions',
      'job_applications',
      'latency_samples', 'login_codes', 'meeting_events', 'meeting_reviews', 'meetings', 'provider_transport_samples',
      'review_worker_heartbeats', 'schema_migrations', 'speech_latency_samples', 'user_embedding_settings', 'user_settings', 'users',
    ].sort());
  });

  it('у пользователя не может быть двух активных контекстов', async () => {
    await insertUser(db, 'u1');
    await insertContext(db, 'u1');
    await expect(insertContext(db, 'u1')).rejects.toThrow(/contexts_one_active/);
  });
});
