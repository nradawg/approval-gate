import { apply, createApproval } from './reducer.js';
import { checkExecutable, explain, remainingDecisionMs, remainingExecutionMs, statusAt } from './observe.js';
import {
  ApprovalError,
  type ApplyResult,
  type ApprovalState,
  type Clock,
  type DecisionKind,
  type ExecutionVerdict,
  type ObservedStatus,
} from './types.js';

/**
 * The only file in this package that is allowed to hold a clock.
 *
 * Concentrating the clock here is what makes the rest of the module testable and
 * replayable, but it is not sufficient on its own. Each method reads the clock
 * exactly once and threads that single value everywhere it is needed, because two
 * reads inside one logical operation can straddle a deadline: the well-known
 * version of this bug is a handler that checks `Date.now() <= expiresAt`, passes,
 * then stamps the decision with a second `Date.now()` that is one millisecond
 * past the deadline, producing a record the same handler would have rejected.
 */

export interface GateSpec {
  id: string;
  subject: string;
  decisionWindowMs: number;
  executionWindowMs?: number;
  /** Omit to stamp the request from the gate's clock, read exactly once. */
  requestedAt?: number;
}

export interface DecideInput {
  commandId: string;
  kind: DecisionKind;
  actor: string;
  reason?: string;
  /**
   * When the decision was actually made. Omit only when the decision is being made
   * right here and now. Anything arriving over a queue, a webhook, or a retry
   * should pass the originating timestamp, otherwise transport latency is charged
   * against the decider's window.
   */
  at?: number;
}

export interface RevokeInput {
  commandId: string;
  actor: string;
  reason: string;
  at?: number;
}

export interface Observation {
  /** The single clock reading this observation was computed from. */
  now: number;
  status: ObservedStatus;
  execution: ExecutionVerdict;
  remainingDecisionMs: number | null;
  remainingExecutionMs: number | null;
}

/** `Date.now`, wrapped so the dependency is visible at the call site. */
export const systemClock: Clock = () => Date.now();

/** A clock stuck at one instant. Useful for replaying a log at a chosen time. */
export function frozenClock(at: number): Clock {
  return () => at;
}

export class ApprovalGate {
  #state: ApprovalState;
  readonly #clock: Clock;

  private constructor(state: ApprovalState, clock: Clock) {
    this.#state = state;
    this.#clock = clock;
  }

  static open(spec: GateSpec, clock: Clock): ApprovalGate {
    assertClock(clock);
    const requestedAt = spec.requestedAt ?? readClock(clock);
    return new ApprovalGate(
      createApproval({
        id: spec.id,
        subject: spec.subject,
        requestedAt,
        decisionWindowMs: spec.decisionWindowMs,
        ...(spec.executionWindowMs !== undefined ? { executionWindowMs: spec.executionWindowMs } : {}),
      }),
      clock,
    );
  }

  /** Rebuild a gate around a state that was persisted elsewhere. */
  static restore(state: ApprovalState, clock: Clock): ApprovalGate {
    assertClock(clock);
    return new ApprovalGate(state, clock);
  }

  /** The current state. Safe to persist; `restore` round-trips it. */
  snapshot(): ApprovalState {
    return this.#state;
  }

  decide(input: DecideInput): ApplyResult {
    const at = input.at ?? readClock(this.#clock);
    const result = apply(this.#state, {
      type: 'decide',
      commandId: input.commandId,
      kind: input.kind,
      actor: input.actor,
      at,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    this.#state = result.state;
    return result;
  }

  revoke(input: RevokeInput): ApplyResult {
    const at = input.at ?? readClock(this.#clock);
    const result = apply(this.#state, {
      type: 'revoke',
      commandId: input.commandId,
      actor: input.actor,
      reason: input.reason,
      at,
    });
    this.#state = result.state;
    return result;
  }

  status(): ObservedStatus {
    return statusAt(this.#state, readClock(this.#clock));
  }

  canExecute(): ExecutionVerdict {
    return checkExecutable(this.#state, readClock(this.#clock));
  }

  explain(): string {
    return explain(this.#state, readClock(this.#clock));
  }

  /**
   * Every derived view from a single clock reading.
   *
   * Calling `status()` and then `canExecute()` reads the clock twice, and the two
   * readings can land on opposite sides of a deadline, so a caller can observe
   * "pending" together with an execution verdict computed after the window closed.
   * Use this when more than one view is needed at once.
   */
  observe(): Observation {
    const now = readClock(this.#clock);
    return {
      now,
      status: statusAt(this.#state, now),
      execution: checkExecutable(this.#state, now),
      remainingDecisionMs: remainingDecisionMs(this.#state, now),
      remainingExecutionMs: remainingExecutionMs(this.#state, now),
    };
  }
}

function assertClock(clock: Clock): void {
  if (typeof clock !== 'function') {
    throw new ApprovalError(
      'INVALID_CLOCK',
      `A gate requires a clock function returning epoch milliseconds, received ${typeof clock}. ` +
        `The clock is an explicit dependency rather than a hidden call to Date.now() so that expiry ` +
        `behaviour can be tested and a log can be replayed at a chosen instant. Pass systemClock in ` +
        `production, or frozenClock(t) in tests.`,
    );
  }
}

/**
 * Validated at the boundary rather than trusted.
 *
 * A clock that returns NaN would otherwise flow into every comparison in the
 * module, and because NaN compares false against everything, a lapsed approval
 * would report as pending indefinitely. That is exactly the failure mode a time
 * check is supposed to prevent, so it has to be loud.
 */
function readClock(clock: Clock): number {
  const now = clock();
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new ApprovalError(
      'INVALID_CLOCK',
      `The clock returned ${typeof now === 'number' ? String(now) : typeof now} instead of a finite number ` +
        `of epoch milliseconds. Every deadline comparison against that value would be false, so approvals ` +
        `would silently never expire. Fix the clock, or fail the request rather than proceeding without a ` +
        `usable notion of time.`,
    );
  }
  return now;
}
