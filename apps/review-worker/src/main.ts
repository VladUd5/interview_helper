import { randomUUID } from 'node:crypto';
import { ReviewWorkerClient } from './client.js';
import { createDirectReviewTransport } from './direct-http.js';
import { createLocalReviewModel, createRemoteReviewModel, validateReviewCoreOrigin, validateReviewLoopbackOrigin } from './local-model.js';
import { createReviewGenerator, createReviewV2Generator } from './model-generator.js';
import { practiceIdentity } from './practice-contracts.js';
import { createPracticeIteration } from './practice-worker.js';
import { EvidenceReviewWorker, createReviewWorker } from './worker.js';

const stop = new AbortController();
const stopWorker = () => stop.abort();
process.once('SIGINT', stopWorker);
process.once('SIGTERM', stopWorker);

try {
  const concurrencyRaw = process.env.REVIEW_CONCURRENCY?.trim();
  if (concurrencyRaw && concurrencyRaw !== '1') {
    throw new Error('Review worker concurrency must be 1');
  }
  const pollRaw = process.env.REVIEW_POLL_MS?.trim();
  const idlePollMs = pollRaw ? Number(pollRaw) : undefined;
  if (pollRaw && (!Number.isInteger(idlePollMs) || idlePollMs! < 100 || idlePollMs! > 60_000)) {
    throw new Error('Invalid REVIEW_POLL_MS');
  }

  const protocolRaw = process.env.REVIEW_PROTOCOL_VERSION?.trim();
  const protocolVersion = protocolRaw === '1' ? 1 : !protocolRaw || protocolRaw === '2' ? 2 : null;
  if (protocolVersion === null) {
    throw new Error('Invalid REVIEW_PROTOCOL_VERSION');
  }

  const workerIdRaw = process.env.REVIEW_WORKER_ID?.trim();
  const workerId = workerIdRaw || `review-worker-${process.pid}-${randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId)) {
    throw new Error('Invalid REVIEW_WORKER_ID');
  }

  const coreUrl = validateReviewCoreOrigin(process.env.REVIEW_CORE_URL ?? '');
  const apiKey = process.env.REVIEW_MODEL_API_KEY?.trim() ?? '';
  const modelName = process.env.REVIEW_MODEL_NAME ?? '';

  const transport = createDirectReviewTransport();
  try {
    let model;
    if (apiKey) {
      model = createRemoteReviewModel({
        url: process.env.REVIEW_MODEL_URL ?? '', model: modelName, apiKey, fetch: transport.fetch,
      });
    } else {
      const modelUrl = validateReviewLoopbackOrigin(process.env.REVIEW_MODEL_URL ?? '');
      if (new URL(modelUrl).port === new URL(coreUrl).port) throw new Error('Core and model must use separate ports');
      model = createLocalReviewModel({
        url: modelUrl, model: modelName, fetch: transport.fetch,
      });
    }
    const modelKey = process.env.REVIEW_MODEL_KEY?.trim();
    const provider = process.env.REVIEW_MODEL_PROVIDER?.trim();
    const reviewIdentity = modelKey && provider ? { modelKey, provider, modelName } : undefined;
    const client = new ReviewWorkerClient({
      coreUrl, secret: process.env.REVIEW_WORKER_SECRET ?? '', fetch: transport.fetch, reviewIdentity,
    });
    const worker = protocolVersion === 2
      ? createReviewWorker({
        client,
        generateV2: createReviewV2Generator(model),
        workerId,
        ...(idlePollMs !== undefined ? { idlePollMs } : {}),
      })
      : new EvidenceReviewWorker({
        client,
        generate: createReviewGenerator(model),
        ...(idlePollMs !== undefined ? { idlePollMs } : {}),
      });
    const practice = process.env.PRACTICE_ENABLED === 'true' ? practiceIdentity.safeParse({
      workerId, modelKey: process.env.PRACTICE_MODEL_KEY, provider: process.env.PRACTICE_MODEL_PROVIDER, modelName,
    }) : undefined;
    if (practice && !practice.success) process.stderr.write('Тренировки отключены: настройки воркера неполны.\n');
    await worker.run(stop.signal, practice?.success
      ? createPracticeIteration(client, practice.data, model, { allowTestOnly: process.env.NODE_ENV === 'test' })
      : undefined);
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
