import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

it('exposes an accessible model/latency panel and a locked fixed-delay speech status', () => {
  const html = source('../frontend/index.html');
  const main = source('../frontend/main.ts');
  expect(html).toContain('aria-labelledby="models-heading"');
  expect(html).toContain('id="refresh-model-latency"');
  expect(html).toContain('role="status"');
  expect(html).toContain('id="speech-model-latency"');
  expect(html).toContain('фиксированная задержка модели 80 мс');
  expect(main).toContain('function describeModelLatency');
  expect(main).toContain('function drawSpeechMeasurements');
  expect(main).toContain('const enabledProfiles = available.filter(model => model.enabled !== false)');
  expect(main).toContain('enabledProfiles.length === 1');
  expect(main).toContain('p50 ${Math.round(p50!)} мс');
  expect(main).toContain('item.apiRttMs !== undefined');
  expect(main).toContain('value.kind === "speechRecognition"');
  expect(main).toContain('сигнал тишины → финал');
  expect(main).toContain('Причина резерва:');
  expect(main).toContain('value.fallbackReason');
  expect(main).toContain('символов/с');
});

it('refreshes only the authenticated cached model response and stops when the panel closes', () => {
  const main = source('../frontend/main.ts');
  const refresh = main.slice(main.indexOf('async function refreshModelLatency'), main.indexOf('function drawModelProfiles'));
  expect(refresh).toContain('call<ModelProfiles>("models")');
  expect(refresh).not.toContain('"models-set"');
  expect(main).toContain('window.setTimeout(tick, 15_000)');
  expect(main).toContain('dialog.addEventListener("close", stopModelRefresh)');
  expect(main).toContain('function stopModelRefresh()');
  expect(main).toContain('modelRefreshPending');
});
