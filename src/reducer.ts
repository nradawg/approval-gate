import {
  ApprovalError,
  type ApplyResult,
  type ApprovalCommand,
  type ApprovalEvent,
  type ApprovalSpec,
  type ApprovalState,
  type RefusalCode,
} from './types.js';

/**
 * The reducer. It never reads a clock, and that is the entire design.
 *
 * A reducer that calls `Date.now()` internally produces a different answer on
 * every run, so an approval is both approved and expired depending on which of
 * two code paths reached it first. Time enters this file only as data on a
 * command, which makes `apply` a pure function of (state, command) and makes a
 * log replayable to the identical state a year later.
 */

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Milliseconds must be safe integers.
 *
 * NaN is the dangerous case and the reason this check is explicit rather than a
 * TypeScript annotation. Every comparison against NaN is false, so `at > expiresAt`
 * is false for a NaN `at` and a naive implementation *accepts* the decision, writes
 * NaN into the state, and every later comparison against it silently reads as
 * "inside the window". Fractional millis are rejected for a smaller reason: the
 * decision deadline is an inclusive boundary, and `at === expiresAt` must not depend
 * on float rounding.
 */
function assertMillis(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApprovalError(
      'INVALID_TIME',
      `${label} must be a finite number of epoch milliseconds, received ${describeValue(value)}. ` +
        `NaN and Infinity compare false against every deadline, so an unchecked value here would ` +
        `be treated as inside the decision window and would poison every later comparison. ` +
        `Pass an integer such as Date.now(), or fail the operation upstream if your clock is broken.`,
    );
  }
  if (!Number.isSafeInteger(value)) {
    throw new ApprovalError(
      'INVALID_TIME',
      `${label} must be a safe integer number of epoch milliseconds, received ${value}. ` +
        `Fractional or out-of-range milliseconds make the inclusive deadline comparison ` +
        `(at === expiresAt) depend on floating point rounding, so the same instant can read as ` +
        `inside the window in one code path and outside it in another. Round to whole ` +
        `milliseconds before calling.`,
    );
  }
}

function assertNonEmptyString(value: unknown, label: string, code: 'INVALID_SPEC' | 'INVALID_COMMAND'): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApprovalError(
      code,
      `${label} must be a non-empty string, received ${describeValue(value)}. ` +
        `This value ends up in the audit log and in idempotency keys, and an empty one makes ` +
        `two unrelated records indistinguishable. Supply a real identifier.`,
    );
  }
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `${typeof value} ${String(value)}`;
}

function assertSpec(spec: ApprovalSpec): void {
  if (typeof spec !== 'object' || spec === null) {
    throw new ApprovalError(
      'INVALID_SPEC',
      `createApproval requires an ApprovalSpec object, received ${describeValue(spec)}. ` +
        `Without a spec there is no deadline to compare decisions against. ` +
        `Pass { id, subject, requestedAt, decisionWindowMs }.`,
    );
  }
  assertNonEmptyString(spec.id, 'ApprovalSpec.id', 'INVALID_SPEC');
  assertNonEmptyString(spec.subject, 'ApprovalSpec.subject', 'INVALID_SPEC');
  assertMillis(spec.requestedAt, 'ApprovalSpec.requestedAt');

  if (typeof spec.decisionWindowMs !== 'number' || !Number.isSafeInteger(spec.decisionWindowMs) || spec.decisionWindowMs <= 0) {
    throw new ApprovalError(
      'INVALID_SPEC',
      `ApprovalSpec.decisionWindowMs must be a positive safe integer number of milliseconds, ` +
        `received ${describeValue(spec.decisionWindowMs)}. A window of zero or less puts the deadline ` +
        `at or before the instant of the request, so the approval is born with nothing but a knife-edge ` +
        `to decide on and every decider races the request itself. Pass the time the decider actually ` +
        `has, for example 15 * 60 * 1000 for fifteen minutes.`,
    );
  }

  const expiresAt = spec.requestedAt + spec.decisionWindowMs;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new ApprovalError(
      'INVALID_SPEC',
      `requestedAt (${spec.requestedAt}) plus decisionWindowMs (${spec.decisionWindowMs}) overflows the ` +
        `safe integer range, so the computed deadline ${expiresAt} cannot be compared reliably against ` +
        `a decision timestamp. Use a decision window measured in minutes or hours rather than a sentinel ` +
        `like Number.MAX_SAFE_INTEGER; for an approval that should not expire, use a long window and ` +
        `document it.`,
    );
  }

  if (spec.executionWindowMs !== undefined) {
    if (typeof spec.executionWindowMs !== 'number' || !Number.isSafeInteger(spec.executionWindowMs) || spec.executionWindowMs <= 0) {
      throw new ApprovalError(
        'INVALID_SPEC',
        `ApprovalSpec.executionWindowMs must be a positive safe integer number of milliseconds when ` +
          `present, received ${describeValue(spec.executionWindowMs)}. It bounds how long a grant stays ` +
          `usable after the decision, so a value of zero or less would make every grant unusable the ` +
          `instant after it is given. Omit the field entirely for a grant that does not lapse on its own.`,
      );
    }
  }
}

function assertCommand(command: ApprovalCommand): void {
  if (typeof command !== 'object' || command === null) {
    throw new ApprovalError(
      'INVALID_COMMAND',
      `apply requires an ApprovalCommand object, received ${describeValue(command)}. ` +
        `Pass { type: 'decide', commandId, kind, actor, at } or { type: 'revoke', commandId, actor, at, reason }.`,
    );
  }
  assertNonEmptyString(command.commandId, 'command.commandId', 'INVALID_COMMAND');
  assertNonEmptyString(command.actor, 'command.actor', 'INVALID_COMMAND');
  assertMillis(command.at, 'command.at');

  if (command.type === 'decide') {
    if (command.kind !== 'approve' && command.kind !== 'deny') {
      throw new ApprovalError(
        'INVALID_COMMAND',
        `A decide command's kind must be exactly 'approve' or 'deny', received ${describeValue(command.kind)}. ` +
          `Anything else would have to be guessed at, and guessing wrong on an approval means either ` +
          `executing something nobody sanctioned or blocking something that was. Send one of the two literals.`,
      );
    }
    if (command.reason !== undefined && typeof command.reason !== 'string') {
      throw new ApprovalError(
        'INVALID_COMMAND',
        `A decide command's reason must be a string when present, received ${describeValue(command.reason)}. ` +
          `The reason is copied verbatim into the audit log. Stringify it before calling, or omit the field.`,
      );
    }
  } else if (command.type === 'revoke') {
    assertNonEmptyString(command.reason, 'revoke command reason', 'INVALID_COMMAND');
  } else {
    throw new ApprovalError(
      'INVALID_COMMAND',
      `Unknown command type ${describeValue((command as { type?: unknown }).type)}. ` +
        `This module handles exactly two commands, 'decide' and 'revoke'; expiry is deliberately not a ` +
        `command because it is derived from a timestamp rather than caused by an actor. ` +
        `To observe expiry, call statusAt(state, now).`,
    );
  }
}

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

const SEP = '\u0000';

/**
 * Fields are joined with NUL rather than a printable separator, so that an actor
 * named "alice x" with reason "y" cannot fingerprint identically to an actor named
 * "alice" with reason "x y". A collision there would make a genuinely different
 * command look like the redelivery of an earlier one and silently drop it.
 *
 * An absent reason is tagged distinctly from an empty one, because the two produce
 * different audit records: one event carries no reason field at all, the other
 * carries a reason the actor deliberately left blank. Collapsing them with
 * `reason ?? ''` would let a command recording nothing pass as a duplicate of a
 * command recording an empty string.
 */
function fingerprint(command: ApprovalCommand): string {
  const reason = command.reason === undefined ? `absent${SEP}` : `present${SEP}${command.reason}`;
  const parts =
    command.type === 'decide'
      ? ['decide', command.kind, command.actor, String(command.at), reason]
      : ['revoke', command.actor, String(command.at), reason];
  return parts.join(SEP);
}

function findEventByCommandId(state: ApprovalState, commandId: string): ApprovalEvent | undefined {
  for (const event of state.log) {
    if (event.type !== 'requested' && event.commandId === commandId) return event;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export function createApproval(spec: ApprovalSpec): ApprovalState {
  assertSpec(spec);
  const expiresAt = spec.requestedAt + spec.decisionWindowMs;
  const requested: ApprovalEvent = {
    type: 'requested',
    at: spec.requestedAt,
    id: spec.id,
    subject: spec.subject,
    expiresAt,
  };
  return {
    id: spec.id,
    subject: spec.subject,
    requestedAt: spec.requestedAt,
    expiresAt,
    executionWindowMs: spec.executionWindowMs ?? null,
    decision: null,
    revocation: null,
    lastEventAt: spec.requestedAt,
    seen: {},
    log: [requested],
  };
}

// ---------------------------------------------------------------------------
// Transition
// ---------------------------------------------------------------------------

function refuse(state: ApprovalState, reason: RefusalCode, message: string): ApplyResult {
  return { outcome: 'refused', state, reason, message };
}

export function apply(state: ApprovalState, command: ApprovalCommand): ApplyResult {
  assertCommand(command);

  // 1. Idempotent redelivery, checked before anything time-related.
  //
  // Order matters here. A redelivered `decide` that was applied at t=500 will look
  // like a backwards clock once a revoke at t=900 has landed, so a monotonicity check
  // placed first would refuse a message the broker is simply retrying. Recognising the
  // redelivery first keeps at-least-once transports safe.
  const priorFingerprint = state.seen[command.commandId];
  if (priorFingerprint !== undefined) {
    const currentFingerprint = fingerprint(command);
    if (priorFingerprint !== currentFingerprint) {
      return refuse(
        state,
        'COMMAND_ID_REUSED',
        `Command id ${JSON.stringify(command.commandId)} was already applied to approval ` +
          `${JSON.stringify(state.id)} with a different payload. Treating this as a duplicate would ` +
          `silently discard a real command, and treating it as new would let one id stand for two ` +
          `different decisions in the audit log. Generate a fresh command id for every distinct ` +
          `command, and reuse an id only when retrying the exact same one.`,
      );
    }
    const original = findEventByCommandId(state, command.commandId);
    // `seen` is only ever written alongside the event that command produced, so this
    // is unreachable unless the state was hand-assembled or truncated.
    if (original === undefined) {
      return refuse(
        state,
        'COMMAND_ID_REUSED',
        `Command id ${JSON.stringify(command.commandId)} is recorded as applied on approval ` +
          `${JSON.stringify(state.id)} but no matching event exists in the log. The state has been ` +
          `edited or partially restored, and replaying commands against it would produce a history ` +
          `that never happened. Rebuild the state from its event log with replay().`,
      );
    }
    return { outcome: 'duplicate', state, event: original };
  }

  // 2. Monotonicity. Time may only move forward across recorded events.
  if (command.at < state.lastEventAt) {
    const anchor =
      state.log.length === 1
        ? `the approval was requested at ${state.requestedAt}`
        : `the most recent recorded event happened at ${state.lastEventAt}`;
    return refuse(
      state,
      'CLOCK_WENT_BACKWARDS',
      `This command claims it happened at ${command.at}, but ${anchor}. Accepting it would insert an ` +
        `event before one that downstream systems have already seen and acted on, so the log would no ` +
        `longer describe the order things actually occurred in. Deliver commands in order, or take the ` +
        `timestamp from a source that does not move backwards.`,
    );
  }

  if (command.type === 'decide') return applyDecide(state, command);
  return applyRevoke(state, command);
}

function applyDecide(state: ApprovalState, command: Extract<ApprovalCommand, { type: 'decide' }>): ApplyResult {
  if (state.revocation !== null) {
    return refuse(
      state,
      'ALREADY_REVOKED',
      `Approval ${JSON.stringify(state.id)} was revoked at ${state.revocation.revokedAt} by ` +
        `${JSON.stringify(state.revocation.actor)} (${state.revocation.reason}), so it cannot now be ` +
        `${command.kind === 'approve' ? 'approved' : 'denied'}. Revocation is terminal precisely so that a ` +
        `late decision cannot resurrect authority somebody deliberately withdrew. Raise a new approval ` +
        `request if the action still needs to happen.`,
    );
  }

  if (state.decision !== null) {
    return refuse(
      state,
      'ALREADY_DECIDED',
      `Approval ${JSON.stringify(state.id)} was already ${state.decision.kind === 'approve' ? 'approved' : 'denied'} ` +
        `at ${state.decision.decidedAt} by ${JSON.stringify(state.decision.actor)}. This command carries a ` +
        `different command id, so it is a second decision rather than a retry of the first, and quietly ` +
        `overwriting the record would erase who actually authorised the action. Reuse the original command ` +
        `id if you are retrying, or revoke the existing decision if you intend to change it.`,
    );
  }

  // The comparison is against the decision's own timestamp and the fixed deadline.
  // Nothing here consults "now": a decision made one millisecond before the deadline
  // stays valid no matter how long it sat in a queue before reaching this line.
  if (command.at > state.expiresAt) {
    return refuse(
      state,
      'DECISION_WINDOW_CLOSED',
      `The decision window for approval ${JSON.stringify(state.id)} closed at ${state.expiresAt} and this ` +
        `decision was made at ${command.at}, ${command.at - state.expiresAt}ms too late. Recording it would ` +
        `grant authority the requester's deadline was chosen to withhold. Note that the comparison uses the ` +
        `time the decision was made, not the time you called apply, so a slow queue cannot cause this; ` +
        `if the decider genuinely needs longer, request the approval again with a larger decisionWindowMs.`,
    );
  }

  const event: ApprovalEvent = {
    type: 'decided',
    at: command.at,
    kind: command.kind,
    actor: command.actor,
    commandId: command.commandId,
    ...(command.reason !== undefined ? { reason: command.reason } : {}),
  };

  return {
    outcome: 'applied',
    event,
    state: {
      ...state,
      decision: {
        kind: command.kind,
        actor: command.actor,
        decidedAt: command.at,
        commandId: command.commandId,
        ...(command.reason !== undefined ? { reason: command.reason } : {}),
      },
      lastEventAt: command.at,
      seen: { ...state.seen, [command.commandId]: fingerprint(command) },
      log: [...state.log, event],
    },
  };
}

function applyRevoke(state: ApprovalState, command: Extract<ApprovalCommand, { type: 'revoke' }>): ApplyResult {
  if (state.revocation !== null) {
    return refuse(
      state,
      'ALREADY_REVOKED',
      `Approval ${JSON.stringify(state.id)} was already revoked at ${state.revocation.revokedAt} by ` +
        `${JSON.stringify(state.revocation.actor)}. A second revocation under a new command id would add a ` +
        `second entry to the audit log for authority that was already gone, which reads as two separate ` +
        `withdrawals of the same grant. If this is a retry, resend it with the original command id.`,
    );
  }

  if (state.decision !== null && state.decision.kind === 'deny') {
    return refuse(
      state,
      'REVOKE_AFTER_DENIAL',
      `Approval ${JSON.stringify(state.id)} was denied at ${state.decision.decidedAt}, so there is no grant ` +
        `to revoke. Recording a revocation would suggest authority existed and was taken away, when in fact ` +
        `it was never given. Nothing further is required; the denial already blocks execution.`,
    );
  }

  if (state.decision === null && command.at > state.expiresAt) {
    return refuse(
      state,
      'REVOKE_AFTER_LAPSE',
      `Approval ${JSON.stringify(state.id)} was never decided and its decision window closed at ` +
        `${state.expiresAt}, ${command.at - state.expiresAt}ms before this revocation. It already grants ` +
        `nothing, and recording a revocation would credit an actor with withdrawing authority that had ` +
        `lapsed on its own. If you want an explicit record of refusal, deny the approval before the window ` +
        `closes rather than revoking it afterwards.`,
    );
  }

  // Deliberately reachable when `command.at > state.expiresAt` and a decision exists.
  // The decision window bounds when a decision may be made; it does not bound how long
  // the resulting grant lives, so it must not bound revocation either. An approval
  // granted with an hour-long execution window has to stay revocable for that hour.
  const event: ApprovalEvent = {
    type: 'revoked',
    at: command.at,
    actor: command.actor,
    commandId: command.commandId,
    reason: command.reason,
  };

  return {
    outcome: 'applied',
    event,
    state: {
      ...state,
      revocation: {
        actor: command.actor,
        revokedAt: command.at,
        commandId: command.commandId,
        reason: command.reason,
      },
      lastEventAt: command.at,
      seen: { ...state.seen, [command.commandId]: fingerprint(command) },
      log: [...state.log, event],
    },
  };
}

/**
 * Fold a command sequence over a fresh approval.
 *
 * Because `apply` never reads a clock, this returns the same state whenever it
 * runs. That property is what makes an approval log auditable: the answer to
 * "was this authorised" does not depend on when the question is asked.
 */
export function replay(
  spec: ApprovalSpec,
  commands: readonly ApprovalCommand[],
): { state: ApprovalState; results: ApplyResult[] } {
  let state = createApproval(spec);
  const results: ApplyResult[] = [];
  for (const command of commands) {
    const result = apply(state, command);
    results.push(result);
    state = result.state;
  }
  return { state, results };
}
