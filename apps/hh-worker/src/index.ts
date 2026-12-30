import { loadHhWorkerConfig } from './config.js';
import { HhWorker } from './worker.js';

const stop = new AbortController();
const onStopSignal = () => stop.abort();
process.once('SIGINT', onStopSignal);
process.once('SIGTERM', onStopSignal);

try {
  const config = loadHhWorkerConfig(process.env);
  if (!config.workerSecret) {
    throw new Error('HH_WORKER_SECRET must be set');
  }
  const worker = new HhWorker({ config });
  await worker.run(stop.signal);
} catch {
  process.stderr.write('Не удалось запустить hh-worker. Проверьте переменные окружения.\n');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', onStopSignal);
  process.off('SIGTERM', onStopSignal);
}
