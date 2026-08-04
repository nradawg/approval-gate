/**
 * Types for a single approval's lifecycle.
 *
 * Every timestamp in this file is epoch milliseconds supplied by the caller.
 * Nothing in `reducer.ts` or `observe.ts` may read a clock; see `gate.ts` for
 * the one place a clock is allowed to live.
 */

export type DecisionKind = 'approve' | 'deny';

/** A monotonic-ish source of epoch milliseconds. `Date.now` satisfies it. */
export type Clock = () => number;

export interface ApprovalSpec {
  /** Stable identifier for this approval. Used only in messages and equality. */
  id: string;
  /** What is being approved, in words a human will read in an audit log. */
  subject: string;
  /** When the approval was requested, epoch millis. Required: the library never invents it. */
  requestedAt: number;
  /** How long the decider has, in millis. `expiresAt = requestedAt + decisionWindowMs`. */
  decisionWindowMs: number;
  /**
   * Optional bound on how long a grant stays usable, measured from the instant of
   * the decision. Omit for a grant that does not lapse on its own.
   *
   * This is a different deadline from `decisionWindowMs` and conflating the two is
   * the central bug this module exists to avoid. See `checkExecutable`.
   */
  executionWindowMs?: number;
}

export interface Decision {
  kind: DecisionKind;
  actor: string;
  /**
   * The instant the decision was made, not the instant this process handled it.
   * A decision that spent four seconds in a queue is still a decision made when
   * the human made it.
   */
  decidedAt: number;
  commandId: string;
  reason?: string;
}

export interface Revocation {
  actor: string;
  revokedAt: number;
  commandId: string;
  reason: string;
}

export type ApprovalEvent =
  | {
      type: 'requested';
      at: number;
      id: string;
      subject: string;
      expiresAt: number;
    }
  | {
      type: 'decided';
      at: number;
      kind: DecisionKind;
      actor: string;
      commandId: string;
      reason?: string;
    }
  | {
      type: 'revoked';
      at: number;
      actor: string;
      commandId: string;
      reason: string;
    };

export interface ApprovalState {
  readonly id: string;
  readonly subject: string;
  readonly requestedAt: number;
  /** Inclusive. A decision whose `at` equals this value is inside the window. */
  readonly expiresAt: number;
  readonly executionWindowMs: number | null;
  readonly decision: Decision | null;
  readonly revocation: Revocation | null;
  /**
   * The `at` of the most recent applied event. Commands claiming an earlier
   * instant are refused rather than silently reordered.
   */
  readonly lastEventAt: number;
  /** commandId -> payload fingerprint, for idempotent redelivery. */
  readonly seen: Readonly<Record<string, string>>;
  readonly log: readonly ApprovalEvent[];
}

export interface DecideCommand {
  type: 'decide';
  /** Caller-supplied idempotency key. Redelivering the same id is a no-op. */
  commandId: string;
  kind: DecisionKind;
  actor: string;
  /** When the decision was made. Not when you are calling `apply`. */
  at: number;
  reason?: string;
}

export interface RevokeCommand {
  type: 'revoke';
  commandId: string;
  actor: string;
  at: number;
  /** Required: a grant taken away without a recorded reason is unauditable. */
  reason: string;
}

export type ApprovalCommand = DecideCommand | RevokeCommand;

export type RefusalCode =
  | 'DECISION_WINDOW_CLOSED'
  | 'ALREADY_DECIDED'
  | 'ALREADY_REVOKED'
  | 'REVOKE_AFTER_DENIAL'
  | 'REVOKE_AFTER_LAPSE'
  | 'CLOCK_WENT_BACKWARDS'
  | 'COMMAND_ID_REUSED';

export type ApplyResult =
  | { outcome: 'applied'; state: ApprovalState; event: ApprovalEvent }
  /** The command had already been applied. `state` is unchanged and `event` is the original. */
  | { outcome: 'duplicate'; state: ApprovalState; event: ApprovalEvent }
  | { outcome: 'refused'; state: ApprovalState; reason: RefusalCode; message: string };

export type ObservedStatus = 'pending' | 'approved' | 'denied' | 'revoked' | 'expired';

export type NotExecutableCode =
  | 'NOT_DECIDED'
  | 'LAPSED_UNDECIDED'
  | 'DENIED'
  | 'REVOKED'
  | 'EXECUTION_WINDOW_CLOSED';

export type ExecutionVerdict =
  | {
      executable: true;
      decidedAt: number;
      actor: string;
      /** Null when `executionWindowMs` was not configured. */
      executionDeadline: number | null;
    }
  | { executable: false; code: NotExecutableCode; message: string };

export type ApprovalErrorCode =
  | 'INVALID_SPEC'
  | 'INVALID_COMMAND'
  | 'INVALID_TIME'
  | 'INVALID_CLOCK';

/**
 * Thrown for structurally invalid input: wrong types, NaN, impossible windows.
 *
 * Domain refusals ("this was already decided", "the window closed") are *not*
 * thrown, they come back as `{ outcome: 'refused' }`. The split is deliberate:
 * a human clicking approve on a stale request is ordinary control flow and
 * should not need a try/catch, while a NaN timestamp is a bug in the caller
 * that must be impossible to ignore.
 */
export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode;

  constructor(code: ApprovalErrorCode, message: string) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
  }
}
