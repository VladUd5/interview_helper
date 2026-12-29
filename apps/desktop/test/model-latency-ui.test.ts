import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

it('exposes a simplified accessible models panel with colored ping pickers and hides single speech model', () => {
  const html = source('../frontend/index.html');
  const main = source('../frontend/main.ts');
  const css = source('../frontend/style.css');
  expect(html).toContain('aria-labelledby="models-heading"');
  expect(html).toContain('id="dual-answer-toggle"');
  expect(html).toContain('id="models-saved-badge"');
  expect(html).toContain('data-model-picker="fast"');
  expect(html).toContain('data-model-picker="text"');
  expect(html).toContain('data-model-picker="vision"');
  expect(html).not.toContain('id="refresh-model-latency"');
  expect(html).not.toContain('id="live-latency-summary"');
  expect(html).not.toContain('id="documents-next-session-note"');
  expect(css).toContain('--ping-fast: #4ade80');
  expect(css).toContain('--ping-mid: #facc15');
  expect(css).toContain('--ping-slow: #f87171');
  expect(main).toContain('function cleanModelTitle');
  expect(main).toContain('function resolveModelPingMs');
  expect(main).toContain('function pingTier');
  expect(main).toContain('model.enabled !== false');
  expect(main).toContain('enabledProfiles.length <= 1');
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

it('supports English Effort controls, TTFT badges, local file context option, dialog drag, and no grab cursor', () => {
  const html = source('../frontend/index.html');
  const main = source('../frontend/main.ts');
  const css = source('../frontend/style.css');

  expect(html).toContain('class="model-effort-label">Effort<');
  expect(html).toContain('data-effort="off"');
  expect(html).toContain('data-effort="low"');
  expect(html).toContain('data-effort="medium"');
  expect(html).toContain('class="model-picker-ttft"');
  expect(html).not.toContain('Думание');

  expect(html).toContain('id="local-context-file"');
  expect(html).not.toContain('+ Файл');
  expect(main).toContain('__local_file__');
  expect(main).toContain('context-local');
  expect(main).toContain('reasoning-set');

  expect(html).not.toContain('data-tauri-drag-region');
  expect(main).toContain('begin_window_drag');
  expect(main).toContain('step_window_drag');
  expect(main).toContain('end_window_drag');
  expect(css).not.toMatch(/cursor\s*:\s*(grab|grabbing)/i);
  expect(css).toContain('@media (max-width: 580px)');
  expect(main).toContain('value.kind === "transcriptDraft"');
  expect(main).toContain('liveTranscriptDraft');
  expect(css).toContain('.transcript-draft');
});
