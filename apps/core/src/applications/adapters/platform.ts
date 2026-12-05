import type { Preview } from '../store.js';

export interface Operation {
  operationId: string;
  externalAccountId: string;
}

export interface Dispatch extends Operation {
  preview: Preview;
}

export interface Acceptance extends Operation {
  receipt: string;
}

export type Submission =
  | { kind: 'accepted'; acceptance: Acceptance }
  | { kind: 'rejected' }
  | { kind: 'not_sent' }
  | { kind: 'unknown' };

export interface Platform {
  submit(dispatch: Dispatch, signal: AbortSignal): Promise<Submission>;
  reconcile?(operation: Operation, signal: AbortSignal): Promise<Acceptance | undefined>;
}
