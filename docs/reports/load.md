# Отчёт нагрузочного прогона

- Адрес узла: `127.0.0.1:45997`
- Адрес метрик: `http://127.0.0.1:39261`
- Встреч: 5
- Длительность: 120 с
- Отправлено фрагментов: 11957
- Получено узлом фрагментов: 11957
- Итог: **пройден**

| Критерий | Результат | Детали |
|---|---|---|
| Отправленные фрагменты совпадают с полученными, звук не отброшен | пройден | отправлено 11957, принято 11957, отброшено 0 байт |
| Event loop p99 < 50 мс во всех замерах | пройден | максимум 11.00 мс |
| Overhead p95 < 50 мс в последнем замере | пройден | 3.00 мс |
| Heap в конце не более чем на 20% выше пятой минуты | не применим | не применим: прогон короче 6 минут |
| Каждое объявление получило непустой ответ без ошибки | пройден | 15 ответов, пустых и ошибочных нет |

| Минута прогона (последний замер минуты) | Встречи | Дорожки | Фрагменты всего | Отброшено байт | Event loop p99, мс | Heap, МБ | RSS, МБ | Outbox | Overhead p50, мс | Overhead p95, мс |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 5 | 10 | 4989 | 0 | 10.99 | 60.61 | 198.81 | 0 | 1.00 | 3.00 |
| 1 | 5 | 10 | 10965 | 0 | 10.93 | 62.94 | 176.54 | 0 | 1.00 | 3.00 |
| 2 | 5 | 0 | 11957 | 0 | 10.99 | 62.40 | 176.54 | 5 | 1.00 | 3.00 |


## Стендовый прогон H20

- Команда: `npx tsx /tmp/ia-h20-load-cadence.ts`
- Стенд: `startSystem` (локальный HTTP/gRPC узел + ядро, fake providers), PostgreSQL из `deploy/compose.dev.yml` на `127.0.0.1:54329`.
- Разрешённые адреса: `load1@test.local, load2@test.local, load3@test.local, load4@test.local, load5@test.local` через аргумент `emails` в `startSystem`.
- Сценарий: три разных fake-вопроса на 2, 42 и 82 секунде каждой дорожки, то есть один новый вопрос каждые 40 с; параметры `meetings=5`, `seconds=120`.
- Возвращённый статус: **пройден**.

### Команды запуска и воспроизведение

```sh
docker compose -f deploy/compose.dev.yml up -d
docker compose -f deploy/compose.dev.yml ps
npx tsx /tmp/ia-h20-load-cadence.ts
```

Временный скрипт `/tmp/ia-h20-load-cadence.ts` (исходники репозитория не менялись для запуска):

```ts
import { startSystem } from '/home/vladislav/Рабочий_стол/final/tools/testclient/test/system.js';
import { runLoad } from '/home/vladislav/Рабочий_стол/final/tools/load/src/load.js';

async function main() {
  const emails = Array.from({ length: 5 }, (_, i) => `load${i + 1}@test.local`);
  const system = await startSystem({
    emails,
    code: '000000',
    script: [
      { lane: 'them', atSec: 2, text: 'Что изменилось за последние сорок секунд?' },
      { lane: 'them', atSec: 42, text: 'Как продвигается текущая задача?' },
      { lane: 'them', atSec: 82, text: 'Почему мы выбрали этот подход?' },
    ],
  });
  try {
    const result = await runLoad({ addr: system.addr, metrics: system.httpUrl, meetings: 5, seconds: 120,
      code: '000000', log: console.log });
    if (!result.passed) process.exitCode = 1;
  } finally {
    await system.stop();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
```

### Неуспешные попытки и ограничения

- Первая попытка `npx tsx /tmp/ia-h20-load.ts` завершилась до старта стенда с exit code 1: внешний `.ts`-скрипт был обработан как CommonJS; esbuild сообщил `Top-level await is currently not supported with the "cjs" output format` (четыре места с top-level await). Скрипт был обёрнут в `main()`, повторный запуск прошёл. При запусках также выведено предупреждение npm `Unknown env config "http-proxy"`; на прогон оно не повлияло.
- Первая конфигурация с `repeatEverySec: 40` дала 5 объявлений (по одному на встречу), хотя звук дошёл полностью. Это не потеря доставки: `judge()` штатно подавляет подряд идущую точную копию недавней реплики. Для проверки cadence нагрузочный сценарий использует разные тексты вопросов; повторный прогон получил 15 объявлений (по три на встречу) и ответил на каждое.
- Критерий heap на пятой минуте не применялся по правилу H17 для прогона короче 6 минут. Этот прогон не заменяет полный 30×30-минутный тест, который здесь не запускался.
- Адреса узла и HTTP-метрик назначаются динамически и относятся только к этому запуску. PostgreSQL уже работал до прогона; команда `docker compose ... up -d` приведена для подготовки стенда.

## Подготовка полного T36: изолированный узел

Ниже воспроизводимый локальный сценарий, а не результат полного прогона. И ядро, и генератор
нагрузки находятся вне процесса узла: `heapUsedMb` и задержка цикла событий относятся только
к узлу. Используются локальная PostgreSQL, отдельная временная схема, подставные
провайдеры и фиксированный тестовый код; SMTP и внешние сервисы не нужны.

Запускать из корня репозитория в изолированном локальном окружении: тестовый узел
слушает динамические порты на всех интерфейсах, хотя сценарий обращается к нему только
через loopback. Остановите другие замеры этого узла: чтение `/metrics` сбрасывает
гистограмму задержки цикла событий.

```bash
docker compose -f deploy/compose.dev.yml up -d --pull never

# Короткая проверка стенда: реальное gRPC и 30 сессий, без проверки роста памяти.
# Для полного T36 после разрешения заменить LOAD_SECONDS=20 на LOAD_SECONDS=1800
# и указать новый путь LOAD_REPORT, чтобы не затереть короткий отчёт.
LOAD_SECONDS=20 LOAD_REPORT=/tmp/ia-t36-preflight.md \
  node --conditions=development --import tsx --input-type=module <<'JS'
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { startCoreApp, SECRET } from './apps/core/test/helpers/app.ts';
import { runLoad } from './tools/load/src/load.ts';

const meetings = 30;
const seconds = Number(process.env.LOAD_SECONDS);
const report = process.env.LOAD_REPORT;
if (![20, 1800].includes(seconds) || !report) throw new Error('Задайте длительность и путь отчёта');

const work = await mkdtemp(join(tmpdir(), 'ia-t36-'));
let core;
let node;
let exited;
let lines;
const shutdown = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    shutdown.abort();
  });
}
try {
  const speechFile = join(work, 'speech.json');
  const questions = Array.from({ length: Math.ceil(seconds / 40) }, (_, index) => ({
    lane: 'them',
    atSec: 2 + index * 40,
    text: `Что проверяет индекс номер ${index + 1}?`,
  }));
  await writeFile(speechFile, JSON.stringify(questions));
  core = await startCoreApp({ listen: true, code: '000000' });
  for (let index = 1; index <= meetings; index++) {
    await core.allow(`load${index}@test.local`);
  }
  shutdown.signal.throwIfAborted();
  node = spawn(process.execPath, [
    '--conditions=development', '--import', 'tsx', 'apps/node/src/main.ts',
  ], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'development',
      CORE_URL: core.url,
      NODE_SECRET: SECRET,
      SPEECH_PROVIDER: 'fake',
      FAKE_SPEECH_SCRIPT: speechFile,
      GRPC_PORT: '0',
      HTTP_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  exited = new Promise((resolve) => node.once('close', resolve));
  lines = createInterface({ input: node.stdout });
  const ports = await Promise.race([
    new Promise((resolve) => {
      lines.on('line', (line) => {
        const entry = JSON.parse(line);
        if (entry.msg === 'node started') resolve(entry);
      });
    }),
    once(node, 'close', {
      signal: AbortSignal.any([AbortSignal.timeout(15_000), shutdown.signal]),
    }).then(([code]) => { throw new Error(`Узел остановился при запуске: ${code}`); }),
  ]);
  const load = runLoad({
    addr: `127.0.0.1:${ports.grpcPort}`,
    metrics: `http://127.0.0.1:${ports.httpPort}`,
    meetings, seconds, code: '000000', out: report, log: console.log,
  });
  const result = await Promise.race([
    load,
    once(shutdown.signal, 'abort').then(() => undefined),
  ]);
  if (result && !result.passed) process.exitCode = 1;
} catch (error) {
  if (!shutdown.signal.aborted) throw error;
} finally {
  if (node) {
    node.kill('SIGTERM');
    const force = setTimeout(() => node.kill('SIGKILL'), 10_000);
    try {
      await exited;
    } finally {
      clearTimeout(force);
      lines?.close();
    }
  }
  try {
    await core?.stop();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
if (shutdown.signal.aborted) process.exit(process.exitCode);
JS
```

Для полного T36 сохраните поминутный отчёт и проверьте не только итоговый код, но и
каденс: по сценарию в каждой встрече ожидается 45 вопросов, суммарно 1350 объявлений
с ответами. Инструмент проверяет ответ на каждое **полученное** объявление, но не
проверяет, что получены все запланированные объявления.
Проверка памяти применяется только в полном прогоне; результат 20-секундной проверки
нельзя переносить на 30 минут.

При отклонении heap проверьте, в частности, `FakeText.calls`: подставной провайдер
сохраняет полную структуру каждого запроса в диагностическом массиве. Это известный
источник удержания памяти именно на fake-стенде; он не является доказательством ни
прохождения, ни отказа критерия T36.

### Результат короткой проверки изолированного стенда

| Встречи × длительность | Фрагменты принято / отправлено | Отброшено | Event loop p99 (макс.) | Overhead p95 | Ответы |
|---|---:|---:|---:|---:|---:|
| 30 × 20 с | 11954 / 11954 | 0 байт | 11,45 мс | 1,00 мс | 30 / 30 |

Код выхода — 0. Отчёт короткого прогона: `/tmp/ia-t36-preflight.md`.
Полный прогон 30 × 30 минут не выполнялся; проверка роста памяти остаётся открытой.
