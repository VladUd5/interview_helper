import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));

it.each([
  ['http://127.0.0.1:1', ''],
  ['http://127.0.0.1:1', 'http://192.0.2.1:8080'],
  ['https://core.example.test', 'http://127.0.0.1:1'],
  ['http://127.0.0.1', 'http://127.0.0.1:80'],
  ['http://127.0.0.1:8080', 'http://[::1]:8080'],
])('refuses to start unless Core and model use distinct local ports: %s, %s', (coreUrl, modelUrl) => {
  const sentinel = 'test-private-review-token';
  const result = spawnSync(process.execPath, ['--import', 'tsx', main], {
    env: { ...process.env, REVIEW_CORE_URL: coreUrl, REVIEW_WORKER_SECRET: sentinel,
      REVIEW_MODEL_URL: modelUrl, REVIEW_MODEL_NAME: 'test-model' },
    encoding: 'utf8',
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('Не удалось запустить воркер разбора. Проверьте его настройки.');
  expect(result.stderr).not.toContain(sentinel);
});
