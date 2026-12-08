import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { liveLimits } from '../src/providers/benchmark-budget.js';

const exec = promisify(execFile);
const enabled = process.env.RUN_LIVE_MODEL_BENCHMARK === '1' && process.env.RUN_LIVE_MODEL_BENCHMARK_TEST === '1';

it.skipIf(!enabled)('verifies an approved Nexara 80 ms synthetic-speech smoke under separate caps', async () => {
  liveLimits(process.env);
  const prices = process.env.MODEL_BENCHMARK_PRICE_FILE?.trim();
  if (!prices || !process.env.NEXARA_API_KEY?.trim()) throw new Error('Missing approved benchmark prices or credential');
  const { stdout } = await exec(process.execPath, ['--conditions=development', '--import', 'tsx',
    'apps/node/src/model-benchmark-cli.ts', '--live', '--stt-only', '--mode', 'cold', '--samples', '1', '--prices', prices],
  { timeout: 95_000, maxBuffer: 16_384 });
  expect(stdout).toContain('Source: live-benchmark.');
  expect(stdout).toContain('nexara-realtime / cold / mixed');
}, 100_000);
