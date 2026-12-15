import { CoreError } from '@ia/shared';

const LEASE_MS = 5_000;
const RENEW_MS = 2_500;
const MAX_IDLE_ACCOUNTS = 1024;

type Verify = (userId: string, token: string, signal: AbortSignal) => Promise<void>;
type OnFailure = (error: CoreError) => void;

/** Short, request-start-anchored authority; local timers never wait for a hung Core. */
export class AccountLease {
  private until = 0;
  private denied = false;
  private expiry?: NodeJS.Timeout;
  private renewal?: NodeJS.Timeout;
  private pending?: { controller: AbortController; result: Promise<void> };
  private readonly listeners = new Set<OnFailure>();

  constructor(readonly userId: string, private readonly token: string, private readonly tokenExpiry: number,
    private readonly verify: Verify, private readonly shutdown: AbortSignal) {}

  get watched(): boolean { return this.listeners.size > 0; }

  get failure(): CoreError | undefined {
    if (this.denied || Date.now() >= this.tokenExpiry) return new CoreError('access_denied');
    if (this.shutdown.aborted || performance.now() >= this.until) return new CoreError('unavailable');
  }

  async refresh(allowRecent: boolean): Promise<void> {
    if (this.denied || Date.now() >= this.tokenExpiry) throw new CoreError('access_denied');
    if (this.shutdown.aborted) throw new CoreError('unavailable');
    if (!this.pending) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, this.shutdown]);
      const until = performance.now() + LEASE_MS;
      const result = this.verify(this.userId, this.token, signal).then(() => {
        if (signal.aborted) throw new CoreError('unavailable');
        this.until = until;
        if (this.failure) throw this.failure;
        if (this.watched) this.armExpiry();
      }).catch((error: unknown) => {
        if (error instanceof CoreError && (error.code === 'access_denied' || error.code === 'not_allowed')) {
          this.denied = true;
          this.notify(new CoreError('access_denied'));
        }
        throw error;
      }).finally(() => { this.pending = undefined; });
      this.pending = { controller, result };
    }
    try { await this.pending.result; }
    catch (error) {
      if (!(allowRecent && error instanceof CoreError && error.code === 'unavailable' && !this.failure)) throw error;
    }
  }

  watch(onFailure: OnFailure): () => void {
    const error = this.failure;
    if (error) throw error;
    this.listeners.add(onFailure);
    if (!this.renewal) {
      this.armExpiry();
      this.renewal = setInterval(() => {
        if (!this.pending) void this.refresh(false).catch(() => { /* expiry is independent */ });
      }, RENEW_MS);
      this.renewal.unref();
    }
    return () => {
      this.listeners.delete(onFailure);
      if (!this.watched) this.stopWatching();
    };
  }

  close(): void {
    this.listeners.clear();
    this.stopWatching();
  }

  private armExpiry(): void {
    clearTimeout(this.expiry);
    const remaining = Math.min(this.until - performance.now(), this.tokenExpiry - Date.now());
    this.expiry = setTimeout(() => {
      const error = this.failure;
      if (error) this.notify(error); else this.armExpiry();
    }, Math.max(1, Math.ceil(remaining)));
    this.expiry.unref();
  }

  private notify(error: CoreError): void {
    const listeners = [...this.listeners];
    this.close();
    for (const listener of listeners) listener(error);
  }

  private stopWatching(): void {
    clearTimeout(this.expiry);
    clearInterval(this.renewal);
    this.expiry = this.renewal = undefined;
    this.pending?.controller.abort();
  }
}

/** Purely local, bounded cache for recent beta authority and shared active-token leases. */
export class AccountLeases {
  private readonly entries = new Map<string, AccountLease>();

  constructor(private readonly verify: Verify, private readonly shutdown: AbortSignal, private readonly allowRecent: boolean) {}

  get(token: string | undefined): AccountLease | undefined { return token ? this.entries.get(token) : undefined; }

  async verifyToken(userId: string, token: string, expiresAt: number): Promise<void> {
    const account = this.entries.get(token) ?? new AccountLease(userId, token, expiresAt, this.verify, this.shutdown);
    if (account.userId !== userId) throw new CoreError('access_denied');
    this.entries.delete(token);
    this.entries.set(token, account);
    let idle = 0;
    for (const [key, entry] of [...this.entries].reverse()) {
      if (!entry.watched && ++idle > MAX_IDLE_ACCOUNTS) this.entries.delete(key);
    }
    await account.refresh(this.allowRecent);
  }

  close(): void {
    for (const account of this.entries.values()) account.close();
    this.entries.clear();
  }
}
