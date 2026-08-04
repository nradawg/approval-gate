import {
  ApprovalError,
  type ApprovalState,
  type ExecutionVerdict,
  type ObservedStatus,
} from './types.js';

/**
 * Derived views over an approval.
 *
 * Everything here takes `now` as an argument and returns a value. Nothing writes
 * to the state, because expiry is not an event: no actor causes it, and modelling
 * it as a transition is what creates the race this module exists to eliminate.
 *
 * The classic shape of that race is a background sweeper that walks pending
 * approvals and writes `status = 'expired'` while a decision handler concurrently
 * writes `status = 'approved'`. Same wall-clock instant, two orders, two answers,
 * and whichever ran last wins. Here the sweeper has nothing to write: `statusAt`
 * is a function, so asking the question cannot change the answer.
 */

function assertObservationTime(now: unknown): asserts now is number {
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new ApprovalError(
      'INVALID_TIME',
      `The observation time must be a finite number of epoch milliseconds, received ` +
        `${typeof now === 'number' ? 'NaN or Infinity' : typeof now}. Every comparison against NaN is ` +
        `false, so a NaN here would make a lapsed approval report as pending forever rather than ` +
        `failing loudly. Pass Date.now(), or the timestamp of the request you are servicing.`,
    );
  }
}

/**
 * The status an observer sees at instant `now`.
 *
 * The order of these branches is the load-bearing part. A recorded decision is
 * checked before the deadline, so an approval decided inside its window keeps
 * reading as approved after the window closes. Checking the deadline first would
 * mean the same approval reports "approved" at 9:59 and "expired" at 10:01
 * without anything having happened in between, and any executor polling the
 * status would refuse work it had already been authorised to do.
 */
export function statusAt(state: ApprovalState, now: number): ObservedStatus {
  assertObservationTime(now);
  if (state.revocation !== null) return 'revoked';
  if (state.decision !== null) return state.decision.kind === 'approve' ? 'approved' : 'denied';
  // Strictly greater than, to agree with the reducer accepting `at === expiresAt`.
  // If this used `>=`, an approval would read as expired one millisecond before the
  // reducer stopped accepting decisions, and a UI would grey out a button that the
  // server would still have honoured.
  return now > state.expiresAt ? 'expired' : 'pending';
}

/**
 * Whether the action this approval guards may run at instant `now`.
 *
 * The execution deadline is measured from `decision.decidedAt`, never from
 * `expiresAt` and never from `now` alone. Comparing `now` against `expiresAt`
 * here is the second half of the expiry race and the more expensive half,
 * because it fails silently in the safe-looking direction: an approval granted
 * one second before the deadline is refused two seconds later, and the operator
 * sees a permission error rather than a bug.
 */
export function checkExecutable(state: ApprovalState, now: number): ExecutionVerdict {
  assertObservationTime(now);

  if (state.revocation !== null) {
    return {
      executable: false,
      code: 'REVOKED',
      message:
        `Approval ${JSON.stringify(state.id)} was revoked at ${state.revocation.revokedAt} by ` +
        `${JSON.stringify(state.revocation.actor)}: ${state.revocation.reason}. Revocation withdraws a ` +
        `grant that was previously valid, so any work already started under it should be stopped rather ` +
        `than allowed to finish. Request a fresh approval if the action still needs to happen.`,
    };
  }

  if (state.decision === null) {
    if (now > state.expiresAt) {
      return {
        executable: false,
        code: 'LAPSED_UNDECIDED',
        message:
          `Approval ${JSON.stringify(state.id)} for ${JSON.stringify(state.subject)} reached its decision ` +
          `deadline of ${state.expiresAt} with no decision recorded, and it is now ${now}. Nobody approved ` +
          `or denied this, so treating silence as either would invent an authorisation that does not exist. ` +
          `Request the approval again if the action is still wanted.`,
      };
    }
    return {
      executable: false,
      code: 'NOT_DECIDED',
      message:
        `Approval ${JSON.stringify(state.id)} for ${JSON.stringify(state.subject)} is still pending; the ` +
        `decision window closes at ${state.expiresAt}, in ${state.expiresAt - now}ms. Running now would ` +
        `pre-empt the decision the gate exists to wait for. Poll again, or wait for the decision event.`,
    };
  }

  if (state.decision.kind === 'deny') {
    return {
      executable: false,
      code: 'DENIED',
      message:
        `Approval ${JSON.stringify(state.id)} was denied at ${state.decision.decidedAt} by ` +
        `${JSON.stringify(state.decision.actor)}${state.decision.reason ? `: ${state.decision.reason}` : ''}. ` +
        `A denial is terminal for this approval. Raise a new request with different parameters if the ` +
        `action is still needed.`,
    };
  }

  const deadline =
    state.executionWindowMs === null ? null : state.decision.decidedAt + state.executionWindowMs;

  if (deadline !== null && now > deadline) {
    return {
      executable: false,
      code: 'EXECUTION_WINDOW_CLOSED',
      message:
        `Approval ${JSON.stringify(state.id)} was granted at ${state.decision.decidedAt} with an execution ` +
        `window of ${state.executionWindowMs}ms, so the grant stopped being usable at ${deadline}; it is now ` +
        `${now}, ${now - deadline}ms past that. The grant was valid and simply went unused, which usually ` +
        `means the worker stalled. Request the approval again rather than extending the window after the fact.`,
    };
  }

  return {
    executable: true,
    decidedAt: state.decision.decidedAt,
    actor: state.decision.actor,
    executionDeadline: deadline,
  };
}

/**
 * Milliseconds left to decide, or null once a decision, a revocation, or the
 * deadline has settled the question. Never negative: a negative "remaining"
 * silently reads as a live countdown in most UI code.
 */
export function remainingDecisionMs(state: ApprovalState, now: number): number | null {
  assertObservationTime(now);
  if (state.decision !== null || state.revocation !== null) return null;
  if (now > state.expiresAt) return null;
  return state.expiresAt - now;
}

/**
 * Milliseconds left to act on a grant, measured from the decision. Null when
 * there is no live grant, and null when no execution window was configured
 * (which means the grant does not lapse, not that it has zero time left).
 */
export function remainingExecutionMs(state: ApprovalState, now: number): number | null {
  assertObservationTime(now);
  const verdict = checkExecutable(state, now);
  if (!verdict.executable || verdict.executionDeadline === null) return null;
  return verdict.executionDeadline - now;
}

/** A one-line audit summary. Useful in logs where the full state is too much. */
export function explain(state: ApprovalState, now: number): string {
  const status = statusAt(state, now);
  switch (status) {
    case 'pending':
      return `${state.id} pending until ${state.expiresAt} (${state.expiresAt - now}ms left): ${state.subject}`;
    case 'expired':
      return `${state.id} lapsed undecided at ${state.expiresAt}: ${state.subject}`;
    case 'revoked': {
      const revocation = state.revocation;
      return revocation === null
        ? `${state.id} revoked: ${state.subject}`
        : `${state.id} revoked at ${revocation.revokedAt} by ${revocation.actor} (${revocation.reason}): ${state.subject}`;
    }
    default: {
      const decision = state.decision;
      return decision === null
        ? `${state.id} ${status}: ${state.subject}`
        : `${state.id} ${status} at ${decision.decidedAt} by ${decision.actor}: ${state.subject}`;
    }
  }
}
