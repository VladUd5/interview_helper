import { ReviewWorkerClient } from './client.js';
import { createDirectReviewTransport } from './direct-http.js';
import { createLocalReviewModel, validateReviewLoopbackOrigin } from './local-model.js';
import { createReviewGenerator } from './model-generator.js';
import { EvidenceReviewWorker } from './worker.js';

const stop = new AbortController();
const stopWorker = () => stop.abort();
process.once('SIGINT', stopWorker);
process.once('SIGTERM', stopWorker);

try {
  const modelUrl = validateReviewLoopbackOrigin(process.env.REVIEW_MODEL_URL ?? '');
  const coreUrl = validateReviewLoopbackOrigin(process.env.REVIEW_CORE_URL ?? '');
  if (new URL(modelUrl).port === new URL(coreUrl).port) throw new Error('Core and model must use separate ports');

  const transport = createDirectReviewTransport();
  try {
    const model = createLocalReviewModel({
      url: modelUrl, model: process.env.REVIEW_MODEL_NAME ?? '', fetch: transport.fetch,
    });
    const client = new ReviewWorkerClient({ coreUrl, secret: process.env.REVIEW_WORKER_SECRET ?? '', fetch: transport.fetch });
    await new EvidenceReviewWorker({ client, generate: createReviewGenerator(model) }).run(stop.signal);
  } finally {
    await transport.close();
  }
} catch {
  process.stderr.write('Не удалось запустить воркер разбора. Проверьте его настройки.\n');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', stopWorker);
  process.off('SIGTERM', stopWorker);
}
