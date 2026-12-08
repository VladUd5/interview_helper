export interface BudgetAmount { rub: number; requests: number; audioSeconds: number }

export function liveLimits(env: NodeJS.ProcessEnv): BudgetAmount {
  if (env.RUN_LIVE_MODEL_BENCHMARK !== '1') throw new Error('Live benchmark is not enabled');
  const limit = {
    rub: Number(env.MODEL_BENCHMARK_MAX_RUB),
    requests: Number(env.MODEL_BENCHMARK_MAX_REQUESTS),
    audioSeconds: Number(env.MODEL_BENCHMARK_MAX_AUDIO_SECONDS),
  };
  if (!Object.values(limit).every((n) => Number.isFinite(n) && n > 0) || !Number.isSafeInteger(limit.requests)) {
    throw new Error('Set positive finite RUB, request and audio-seconds caps before live execution');
  }
  return limit;
}

/** Reservations are made synchronously before dispatch, including calls that fail without usage. */
export class BenchmarkBudget {
  private committed: BudgetAmount = { rub: 0, requests: 0, audioSeconds: 0 };
  private reservedRub = 0;
  private reportedRub = 0;
  private unknownRub = 0;

  constructor(private readonly limit: BudgetAmount) {
    if (!Object.values(limit).every((n) => Number.isFinite(n) && n > 0) || !Number.isSafeInteger(limit.requests)) {
      throw new Error('Invalid benchmark limits');
    }
  }

  reserve(amount: BudgetAmount): { finish(reportedRub?: number): void } {
    if (!Number.isFinite(amount.rub) || amount.rub <= 0
      || !Number.isFinite(amount.audioSeconds) || amount.audioSeconds < 0
      || !Number.isSafeInteger(amount.requests) || amount.requests <= 0) {
      throw new Error('Unknown or invalid route pricing');
    }
    const next = { rub: this.committed.rub + amount.rub, requests: this.committed.requests + amount.requests,
      audioSeconds: this.committed.audioSeconds + amount.audioSeconds };
    if (next.rub > this.limit.rub || next.requests > this.limit.requests || next.audioSeconds > this.limit.audioSeconds) {
      throw new Error('Benchmark budget exhausted before dispatch');
    }
    this.committed = next;
    this.reservedRub += amount.rub;
    let finished = false;
    return { finish: (reportedRub) => {
      if (finished) return;
      finished = true;
      if (reportedRub === undefined || !Number.isFinite(reportedRub) || reportedRub < 0) {
        this.unknownRub += amount.rub;
        return;
      }
      this.reportedRub += reportedRub;
      this.committed.rub += reportedRub - amount.rub;
    } };
  }

  summary() {
    return { ...this.committed, reservedRub: this.reservedRub, reportedRub: this.reportedRub, estimatedRub: this.unknownRub };
  }
}
