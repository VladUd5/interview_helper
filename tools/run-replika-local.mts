import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { generateKeyPair } from '@ia/shared';
import pino from 'pino';
import { allowEmail } from '../apps/core/src/auth/codes.js';
import { createSigner } from '../apps/core/src/auth/tokens.js';
import { parseCatalog, syncCatalog } from '../apps/core/src/catalog.js';
import { loadCoreConfig } from '../apps/core/src/config.js';
import { createDb } from '../apps/core/src/db.js';
import { createCoreApp } from '../apps/core/src/http.js';
import { startJobs } from '../apps/core/src/jobs.js';
import { migrate } from '../apps/core/src/migrate.js';
import { HttpCore } from '../apps/node/src/core/http-core.js';
import { buildNode } from '../apps/node/src/node.js';

const image = 'pgvector/pgvector:pg16';
const host = '127.0.0.1';
const email = 'replika-local@example.test';
const coreUrl = `http://${host}:8090`;
const exec = promisify(execFile);

function docker(args: string[], env = process.env) {
  // Never use a remote Docker context or an inherited DOCKER_HOST.
  return exec('docker', ['--host', 'unix:///var/run/docker.sock', ...args], { env, timeout: 15_000 });
}

async function removeDatabase(container: string): Promise<void> {
  const exists = async (): Promise<boolean> => {
    const { stdout } = await docker(['ps', '--all', '--filter', `name=^/${container}$`, '--format', '{{.Names}}']);
    return stdout.split(/\r?\n/).includes(container);
  };
  await docker(['stop', '--time', '3', container]).catch(() => undefined);
  try {
    if (await exists()) {
      // This name is generated for our disposable tmpfs database only.
      await docker(['rm', '--force', container]).catch(() => undefined);
      if (await exists()) throw new Error('Container not removed');
    }
  } catch {
    throw new Error(`Не удалось подтвердить удаление временного контейнера ${container}.`);
  }
}

async function executable(value: string | undefined, name: string): Promise<string> {
  if (!value || !isAbsolute(value) || !(await access(value, constants.X_OK).then(() => true, () => false))) {
    throw new Error(`Укажите абсолютный путь к исполняемому файлу в ${name}.`);
  }
  return value;
}

async function run(): Promise<void> {
  if (process.platform !== 'linux' || process.env.NODE_ENV === 'production') {
    throw new Error('Этот стенд предназначен только для локальной разработки на Linux.');
  }
  const loginCode = process.env.REPLIKA_LOCAL_LOGIN_CODE;
  delete process.env.REPLIKA_LOCAL_LOGIN_CODE;
  if (!loginCode || !/^\d{6}$/.test(loginCode)) throw new Error('Укажите шестизначный REPLIKA_LOCAL_LOGIN_CODE.');
  const codex = await executable(process.env.REPLIKA_CODEX_BIN, 'REPLIKA_CODEX_BIN');
  const python = await executable(process.env.VOSK_PYTHON, 'VOSK_PYTHON');
  const model = process.env.VOSK_MODEL_DIR;
  if (!model || !isAbsolute(model) || !(await access(model, constants.R_OK).then(() => true, () => false))) {
    throw new Error('Укажите абсолютный путь к модели Vosk в VOSK_MODEL_DIR.');
  }

  const stop = new AbortController();
  const stopNow = () => stop.abort();
  process.on('SIGINT', stopNow);
  process.on('SIGTERM', stopNow);
  const container = `replika-local-${randomUUID()}`;
  const password = randomBytes(24).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const directory = await mkdtemp(join(tmpdir(), 'replika-local-'));
  const log = pino({ level: 'warn' });
  let db: ReturnType<typeof createDb> | undefined;
  let app: ReturnType<typeof createCoreApp> | undefined;
  let httpCore: HttpCore | undefined;
  let node: ReturnType<typeof buildNode> | undefined;
  let jobs: ReturnType<typeof startJobs> | undefined;
  let startingDb = false;
  let stage = 'проверка локального образа PostgreSQL/pgvector';
  try {
    await docker(['image', 'inspect', image]);
    stage = 'запуск одноразовой БД';
    stop.signal.throwIfAborted();
    startingDb = true;
    await docker(['run', '--detach', '--rm', '--pull=never', '--name', container,
      '--publish', `${host}::5432`, '--tmpfs', '/var/lib/postgresql/data',
      '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB=replika_local', image],
    { ...process.env, POSTGRES_PASSWORD: password });
    stage = 'ожидание PostgreSQL';
    const deadline = performance.now() + 30_000;
    while (true) {
      stop.signal.throwIfAborted();
      const ready = await docker(['exec', container, 'pg_isready', '-h', host, '-U', 'postgres', '-d', 'replika_local'])
        .then(() => true, () => false);
      if (ready) break;
      if (performance.now() >= deadline) throw new Error('Database startup timed out');
      await delay(250, undefined, { signal: stop.signal });
    }
    const { stdout: mapping } = await docker(['port', container, '5432/tcp']);
    const port = /^127\.0\.0\.1:(\d+)$/.exec(mapping.trim())?.[1];
    if (!port) throw new Error('Database port must be bound to loopback');

    stage = 'миграции и синхронизация каталога';
    db = createDb(`postgresql://postgres:${password}@${host}:${port}/replika_local`);
    await migrate(db);
    const yaml = await readFile(new URL('../config/catalog.codex-local.yaml', import.meta.url), 'utf8');
    await syncCatalog(db, parseCatalog(yaml));
    await allowEmail(db, email);
    stop.signal.throwIfAborted();

    stage = 'Core на 8090';
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const config = loadCoreConfig({ NODE_ENV: 'development', NODE_SECRET: secret,
      DEV_FIXED_CODE: loginCode, FILES_DIR: directory });
    app = createCoreApp({ db, config, signer, log, mailer: { async sendCode() { /* Local code only; no mail. */ } } });
    await app.listen({ host, port: 8090 });
    jobs = startJobs({ db, log, filesDir: directory });

    stage = 'узел встречи на 50051';
    httpCore = new HttpCore({ url: coreUrl, secret });
    node = buildNode({ core: httpCore, log, env: { NODE_ENV: 'development', GRPC_PORT: '50051', HTTP_PORT: '0',
      CORE_URL: coreUrl, NODE_SECRET: secret, REPLIKA_CODEX_BIN: codex, RACE_ON_DEADLINE: '0',
      SPEECH_PROVIDER: 'vosk', VOSK_PYTHON: python, VOSK_MODEL_DIR: model } });
    await node.start();
    console.log(`Реплика: Core ${coreUrl}, gRPC ${host}:50051. Тестовый вход: ${email}.`);
    if (!stop.signal.aborted) await new Promise<void>(resolve => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
  } catch {
    if (!stop.signal.aborted) throw new Error(`Не удалось запустить локальный стенд: ${stage}.`);
  } finally {
    jobs?.stop();
    try { await node?.stop(); }
    finally {
      await Promise.allSettled([httpCore?.close(), app?.close()]);
      try { await db?.end(); }
      finally {
        try { if (startingDb) await removeDatabase(container); }
        finally {
          try { await rm(directory, { recursive: true, force: true }); }
          finally {
            process.removeListener('SIGINT', stopNow);
            process.removeListener('SIGTERM', stopNow);
          }
        }
      }
    }
  }
}

run().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
