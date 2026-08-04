import { describe, expect, it } from 'vitest';
import { ApprovalError, apply, createApproval, explain, replay, statusAt } from '../src/index.js';
import type { ApprovalCommand } from '../src/index.js';
import { EXPIRES, T0, WINDOW, applied, decide, fresh, refusal, revoke, spec } from './helpers.js';

describe('construction', () => {
  it('starts pending with a computed inclusive deadline', () => {
    const state = fresh();
    expect(state.expiresAt).toBe(T0 + WINDOW);
    expect(state.decision).toBeNull();
    expect(state.revocation).toBeNull();
    expect(state.executionWindowMs).toBeNull();
    expect(state.lastEventAt).toBe(T0);
    expect(state.log).toEqual([
      { type: 'requested', at: T0, id: 'apr_1', subject: 'refund 240.00 to customer 88', expiresAt: EXPIRES },
    ]);
    expect(statusAt(state, T0)).toBe('pending');
  });

  it('carries an execution window through when one is given', () => {
    expect(createApproval(spec({ executionWindowMs: 5_000 })).executionWindowMs).toBe(5_000);
  });

  it('refuses a NaN request time', () => {
    expect(() => createApproval(spec({ requestedAt: Number.NaN }))).toThrow(ApprovalError);
    expect(() => createApproval(spec({ requestedAt: Number.NaN }))).toThrow(/compare false against every deadline/);
  });

  it('refuses an infinite request time', () => {
    expect(() => createApproval(spec({ requestedAt: Number.POSITIVE_INFINITY }))).toThrow(ApprovalError);
  });

  it('refuses a fractional request time', () => {
    expect(() => createApproval(spec({ requestedAt: T0 + 0.5 }))).toThrow(/whole\s+milliseconds/);
  });

  it('refuses a decision window of zero', () => {
    expect(() => createApproval(spec({ decisionWindowMs: 0 }))).toThrow(/positive safe integer/);
  });

  it('refuses a negative decision window', () => {
    expect(() => createApproval(spec({ decisionWindowMs: -1 }))).toThrow(/positive safe integer/);
  });

  it('refuses a decision window that overflows the deadline', () => {
    expect(() => createApproval(spec({ decisionWindowMs: Number.MAX_SAFE_INTEGER }))).toThrow(/overflows the/);
  });

  it('refuses an empty id or subject', () => {
    expect(() => createApproval(spec({ id: '' }))).toThrow(/non-empty string/);
    expect(() => createApproval(spec({ subject: '' }))).toThrow(/non-empty string/);
  });

  it('refuses a non-positive execution window', () => {
    expect(() => createApproval(spec({ executionWindowMs: 0 }))).toThrow(/positive safe integer/);
    expect(() => createApproval(spec({ executionWindowMs: -5 }))).toThrow(/positive safe integer/);
  });

  it('refuses a spec that is not an object', () => {
    expect(() => createApproval(null as unknown as ReturnType<typeof spec>)).toThrow(/requires an ApprovalSpec/);
  });
});

describe('decisions', () => {
  it('records an approval with its actor and reason', () => {
    const granted = applied(apply(fresh(), decide({ reason: 'verified with the customer' })));
    expect(granted.decision).toEqual({
      kind: 'approve',
      actor: 'alice',
      decidedAt: T0 + 1_000,
      commandId: 'cmd_decide_1',
      reason: 'verified with the customer',
    });
    expect(statusAt(granted, T0 + 1_000)).toBe('approved');
  });

  it('omits the reason field entirely when none was given', () => {
    const granted = applied(apply(fresh(), decide()));
    expect(granted.decision).not.toHaveProperty('reason');
    expect(granted.log[1]).not.toHaveProperty('reason');
  });

  it('records a denial', () => {
    const denied = applied(apply(fresh(), decide({ kind: 'deny' })));
    expect(statusAt(denied, T0 + 1_000)).toBe('denied');
  });

  it('refuses a second decision under a new command id', () => {
    const granted = applied(apply(fresh(), decide()));
    const { reason, message } = refusal(apply(granted, decide({ commandId: 'cmd_decide_2', kind: 'deny', at: T0 + 2_000 })));
    expect(reason).toBe('ALREADY_DECIDED');
    expect(message).toContain('Reuse the original command id');
  });

  it('refuses an approval that repeats an earlier denial under a new id', () => {
    const denied = applied(apply(fresh(), decide({ kind: 'deny' })));
    expect(refusal(apply(denied, decide({ commandId: 'cmd_decide_2', at: T0 + 2_000 }))).reason).toBe('ALREADY_DECIDED');
  });

  it('refuses a decision after a revocation', () => {
    const withdrawn = applied(apply(fresh(), revoke({ at: T0 + 2_000 })));
    const { reason, message } = refusal(apply(withdrawn, decide({ at: T0 + 3_000 })));
    expect(reason).toBe('ALREADY_REVOKED');
    expect(message).toContain('cannot now be approved');
  });
});

describe('revocation', () => {
  it('withdraws a pending approval before any decision', () => {
    const withdrawn = applied(apply(fresh(), revoke({ at: T0 + 2_000 })));
    expect(statusAt(withdrawn, T0 + 2_000)).toBe('revoked');
    expect(withdrawn.decision).toBeNull();
  });

  it('revokes a live grant', () => {
    const revoked = applied(apply(applied(apply(fresh(), decide())), revoke()));
    expect(statusAt(revoked, T0 + 5_000)).toBe('revoked');
    expect(revoked.decision?.kind).toBe('approve');
  });

  it('revokes a grant long after the decision window closed', () => {
    // The decision deadline bounds when a decision may be made. It does not bound
    // how long the grant lives, so it must not bound revocation either.
    const granted = applied(apply(fresh(), decide({ at: EXPIRES - 1 })));
    const revoked = applied(apply(granted, revoke({ at: EXPIRES + 3_600_000 })));
    expect(statusAt(revoked, EXPIRES + 3_600_001)).toBe('revoked');
  });

  it('refuses to revoke a denial', () => {
    const denied = applied(apply(fresh(), decide({ kind: 'deny' })));
    const { reason, message } = refusal(apply(denied, revoke()));
    expect(reason).toBe('REVOKE_AFTER_DENIAL');
    expect(message).toContain('no grant');
  });

  it('refuses to revoke an approval that lapsed undecided', () => {
    const { reason, message } = refusal(apply(fresh(), revoke({ at: EXPIRES + 1 })));
    expect(reason).toBe('REVOKE_AFTER_LAPSE');
    expect(message).toContain('1ms before this revocation');
  });

  it('refuses a second revocation under a new command id', () => {
    const revoked = applied(apply(fresh(), revoke({ at: T0 + 2_000 })));
    const { reason } = refusal(apply(revoked, revoke({ commandId: 'cmd_revoke_2', at: T0 + 3_000 })));
    expect(reason).toBe('ALREADY_REVOKED');
  });
});

describe('idempotent redelivery', () => {
  it('treats an identical redelivery as a duplicate and leaves the state untouched', () => {
    const granted = applied(apply(fresh(), decide()));
    const replayed = apply(granted, decide());
    expect(replayed.outcome).toBe('duplicate');
    expect(replayed.state).toBe(granted);
    if (replayed.outcome !== 'duplicate') throw new Error('unreachable');
    expect(replayed.event).toEqual(granted.log[1]);
  });

  it('recognises a redelivery even after later events have landed', () => {
    // An at-least-once broker can retry an old message after newer ones committed.
    // Checking ordering before idempotency would refuse this as a backwards clock.
    const granted = applied(apply(fresh(), decide({ at: T0 + 1_000 })));
    const revoked = applied(apply(granted, revoke({ at: T0 + 9_000 })));
    const retry = apply(revoked, decide({ at: T0 + 1_000 }));
    expect(retry.outcome).toBe('duplicate');
    expect(retry.state).toBe(revoked);
  });

  it('refuses a command id reused with a different timestamp', () => {
    const granted = applied(apply(fresh(), decide({ at: T0 + 1_000 })));
    const { reason, message } = refusal(apply(granted, decide({ at: T0 + 1_001 })));
    expect(reason).toBe('COMMAND_ID_REUSED');
    expect(message).toContain('Generate a fresh command id');
  });

  it('refuses a command id reused with a different decision', () => {
    const granted = applied(apply(fresh(), decide()));
    expect(refusal(apply(granted, decide({ kind: 'deny' }))).reason).toBe('COMMAND_ID_REUSED');
  });

  it('refuses a command id reused with a different actor', () => {
    const granted = applied(apply(fresh(), decide()));
    expect(refusal(apply(granted, decide({ actor: 'mallory' }))).reason).toBe('COMMAND_ID_REUSED');
  });

  it('distinguishes an omitted reason from an empty one', () => {
    // The two produce different audit records, so they must not fingerprint alike.
    const granted = applied(apply(fresh(), decide()));
    expect(refusal(apply(granted, decide({ reason: '' }))).reason).toBe('COMMAND_ID_REUSED');
  });

  it('does not let field contents run together across the separator', () => {
    const granted = applied(apply(fresh(), decide({ actor: 'alice x', reason: 'y' })));
    expect(refusal(apply(granted, decide({ actor: 'alice', reason: 'x y' }))).reason).toBe('COMMAND_ID_REUSED');
  });

  it('leaves no trace of a refused command, so retrying it refuses identically', () => {
    const pending = fresh();
    const first = refusal(apply(pending, decide({ at: EXPIRES + 1 })));
    const second = refusal(apply(pending, decide({ at: EXPIRES + 1 })));
    expect(first).toEqual(second);
    expect(pending.seen).toEqual({});
  });

  it('keys idempotency per command id, not per command shape', () => {
    const granted = applied(apply(fresh(), decide()));
    const revoked = applied(apply(granted, revoke()));
    expect(Object.keys(revoked.seen).sort()).toEqual(['cmd_decide_1', 'cmd_revoke_1']);
  });
});

describe('ordering', () => {
  it('refuses a decision claiming to predate the request', () => {
    const { reason, message } = refusal(apply(fresh(), decide({ at: T0 - 1 })));
    expect(reason).toBe('CLOCK_WENT_BACKWARDS');
    expect(message).toContain('the approval was requested at');
  });

  it('refuses a revocation claiming to predate the decision it follows', () => {
    const granted = applied(apply(fresh(), decide({ at: T0 + 5_000 })));
    const { reason, message } = refusal(apply(granted, revoke({ at: T0 + 4_999 })));
    expect(reason).toBe('CLOCK_WENT_BACKWARDS');
    expect(message).toContain('the most recent recorded event happened at');
  });

  it('allows two events in the same millisecond', () => {
    const granted = applied(apply(fresh(), decide({ at: T0 + 3_000 })));
    expect(apply(granted, revoke({ at: T0 + 3_000 })).outcome).toBe('applied');
  });

  it('allows a decision at exactly the request instant', () => {
    expect(apply(fresh(), decide({ at: T0 })).outcome).toBe('applied');
  });
});

describe('command validation', () => {
  it('refuses a NaN decision timestamp instead of silently accepting it', () => {
    // Every comparison against NaN is false, so `at > expiresAt` would be false and
    // a naive reducer would record NaN as a valid in-window decision.
    expect(() => apply(fresh(), decide({ at: Number.NaN }))).toThrow(ApprovalError);
    expect(Number.NaN > EXPIRES).toBe(false);
  });

  it('refuses an infinite decision timestamp', () => {
    expect(() => apply(fresh(), decide({ at: Number.NEGATIVE_INFINITY }))).toThrow(/finite number/);
  });

  it('refuses a fractional decision timestamp', () => {
    expect(() => apply(fresh(), decide({ at: T0 + 0.25 }))).toThrow(/safe integer/);
  });

  it('refuses an unknown command type and says why expiry is not one', () => {
    const bogus = { type: 'expire', commandId: 'cmd_x', actor: 'sweeper', at: T0 } as unknown as ApprovalCommand;
    expect(() => apply(fresh(), bogus)).toThrow(/expiry is deliberately not a/);
  });

  it('refuses a decision kind outside the two literals', () => {
    expect(() => apply(fresh(), decide({ kind: 'maybe' as 'approve' }))).toThrow(/exactly 'approve' or 'deny'/);
  });

  it('refuses an empty command id', () => {
    expect(() => apply(fresh(), decide({ commandId: '' }))).toThrow(/non-empty string/);
  });

  it('refuses an empty actor', () => {
    expect(() => apply(fresh(), decide({ actor: '' }))).toThrow(/non-empty string/);
  });

  it('refuses a non-string decision reason', () => {
    expect(() => apply(fresh(), decide({ reason: 42 as unknown as string }))).toThrow(/must be a string when present/);
  });

  it('requires a reason on every revocation', () => {
    expect(() => apply(fresh(), revoke({ reason: '' }))).toThrow(/non-empty string/);
  });

  it('refuses a command that is not an object', () => {
    expect(() => apply(fresh(), undefined as unknown as ApprovalCommand)).toThrow(/requires an ApprovalCommand/);
  });

  it('refuses a NaN observation time', () => {
    expect(() => statusAt(fresh(), Number.NaN)).toThrow(/observation time must be a finite number/);
  });
});

describe('replay and explanations', () => {
  it('reports every outcome in order, including refusals', () => {
    const { state, results } = replay(spec(), [
      decide({ at: T0 + 100 }),
      decide({ commandId: 'cmd_decide_2', kind: 'deny', at: T0 + 200 }),
      revoke({ at: T0 + 300 }),
    ]);
    expect(results.map((r) => r.outcome)).toEqual(['applied', 'refused', 'applied']);
    expect(statusAt(state, T0 + 400)).toBe('revoked');
    expect(state.log.map((e) => e.type)).toEqual(['requested', 'decided', 'revoked']);
  });

  it('summarises each terminal status in one line', () => {
    const pending = fresh();
    expect(explain(pending, T0 + 1_000)).toContain('pending until');
    expect(explain(pending, EXPIRES + 1)).toContain('lapsed undecided');

    const granted = applied(apply(pending, decide()));
    expect(explain(granted, T0 + 2_000)).toContain('approved at');

    const denied = applied(apply(fresh(), decide({ kind: 'deny' })));
    expect(explain(denied, T0 + 2_000)).toContain('denied at');

    const revoked = applied(apply(granted, revoke()));
    expect(explain(revoked, T0 + 6_000)).toContain('revoked at');
  });

  it('round-trips a state through JSON', () => {
    const granted = applied(apply(fresh(), decide()));
    const restored = JSON.parse(JSON.stringify(granted)) as typeof granted;
    expect(restored).toEqual(granted);
    expect(statusAt(restored, EXPIRES + 1)).toBe('approved');
  });
});
