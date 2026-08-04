import { describe, expect, it, vi } from 'vitest';
import {
  apply,
  checkExecutable,
  createApproval,
  explain,
  remainingDecisionMs,
  remainingExecutionMs,
  replay,
  statusAt,
} from '../src/index.js';
import { EXPIRES, T0, WINDOW, applied, decide, fresh, refusal, revoke, spec } from './helpers.js';

describe('the reducer is clock-free', () => {
  it('never reaches Date.now from createApproval, apply, or any observer', () => {
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now() must not be reachable from pure code');
    });
    try {
      const pending = createApproval(spec());
      const decided = applied(apply(pending, decide({ at: T0 + 10 })));
      expect(statusAt(decided, T0 + 20)).toBe('approved');
      expect(checkExecutable(decided, T0 + 20).executable).toBe(true);
      expect(remainingDecisionMs(pending, T0 + 20)).toBe(WINDOW - 20);
      expect(explain(decided, T0 + 20)).toContain('approved');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('replays a command log to an identical state every time it runs', () => {
    const commands = [decide({ at: T0 + 100 }), revoke({ at: T0 + 5_000 })];
    const first = replay(spec(), commands);
    const second = replay(spec(), commands);
    expect(first.state).toEqual(second.state);
    expect(JSON.stringify(first.state)).toBe(JSON.stringify(second.state));
    expect(first.results.map((r) => r.outcome)).toEqual(['applied', 'applied']);
  });

  it('does not mutate the state it is given', () => {
    const pending = fresh();
    Object.freeze(pending);
    Object.freeze(pending.log);
    const next = applied(apply(pending, decide()));
    expect(pending.decision).toBeNull();
    expect(pending.log).toHaveLength(1);
    expect(next.log).toHaveLength(2);
  });
});

describe('the expiry and decision race', () => {
  it('accepts a decision made at exactly the deadline', () => {
    expect(apply(fresh(), decide({ at: EXPIRES })).outcome).toBe('applied');
  });

  it('refuses a decision made one millisecond past the deadline', () => {
    const { reason, message } = refusal(apply(fresh(), decide({ at: EXPIRES + 1 })));
    expect(reason).toBe('DECISION_WINDOW_CLOSED');
    expect(message).toContain('1ms too late');
  });

  it('reads as pending at exactly the deadline, matching what the reducer accepts', () => {
    // A half-open view over a closed reducer boundary is a real bug: the UI greys
    // out a button the server would still have honoured.
    const pending = fresh();
    expect(statusAt(pending, EXPIRES)).toBe('pending');
    expect(apply(pending, decide({ at: EXPIRES })).outcome).toBe('applied');
  });

  it('reads as expired one millisecond past the deadline', () => {
    expect(statusAt(fresh(), EXPIRES + 1)).toBe('expired');
  });

  it('keeps an approved approval approved long after the window closes', () => {
    const granted = applied(apply(fresh(), decide({ at: EXPIRES - 1 })));
    expect(statusAt(granted, EXPIRES - 1)).toBe('approved');
    expect(statusAt(granted, EXPIRES + 1)).toBe('approved');
    expect(statusAt(granted, EXPIRES + 86_400_000)).toBe('approved');
  });

  it('keeps a denied approval denied after the window closes', () => {
    const denied = applied(apply(fresh(), decide({ kind: 'deny', at: T0 + 5 })));
    expect(statusAt(denied, EXPIRES + 10_000)).toBe('denied');
  });

  it('reaches the same state whether the sweeper observes first or the decision lands first', () => {
    const command = decide({ at: EXPIRES });

    const sweptFirst = fresh();
    expect(statusAt(sweptFirst, EXPIRES + 5)).toBe('expired');
    const afterSweepThenDecide = applied(apply(sweptFirst, command));

    const decidedFirst = fresh();
    const afterDecideThenSweep = applied(apply(decidedFirst, command));
    expect(statusAt(afterDecideThenSweep, EXPIRES + 5)).toBe('approved');

    expect(afterSweepThenDecide).toEqual(afterDecideThenSweep);
    expect(statusAt(afterSweepThenDecide, EXPIRES + 5)).toBe('approved');
  });

  it('charges a decision against when it was made, not when it is processed', () => {
    const pending = fresh();
    // The handler is running four seconds past the deadline, working through a
    // backlog, on a decision the human made one millisecond before it closed.
    expect(statusAt(pending, EXPIRES + 4_000)).toBe('expired');
    expect(apply(pending, decide({ at: EXPIRES - 1 })).outcome).toBe('applied');
  });

  it('lets an observation at a far future instant leave an earlier command applicable', () => {
    // Observations are not events, so they must not advance the ordering watermark.
    const pending = fresh();
    expect(statusAt(pending, T0 + 10_000_000)).toBe('expired');
    expect(apply(pending, decide({ at: T0 + 5 })).outcome).toBe('applied');
  });

  it('records the decision timestamp rather than any observation timestamp', () => {
    const granted = applied(apply(fresh(), decide({ at: T0 + 42 })));
    expect(granted.decision?.decidedAt).toBe(T0 + 42);
    expect(granted.lastEventAt).toBe(T0 + 42);
  });
});

describe('the executor compares against the decision, not against expiry', () => {
  it('executes a grant made just before the deadline when checked well after it', () => {
    const granted = applied(apply(fresh(), decide({ at: EXPIRES - 1_000 })));
    const now = EXPIRES + 2_000;
    // This is exactly the comparison a naive executor makes, and it is true here.
    expect(now > granted.expiresAt).toBe(true);
    expect(checkExecutable(granted, now).executable).toBe(true);
  });

  it('reports the granting actor and a null deadline when no execution window is set', () => {
    const granted = applied(apply(fresh(), decide({ at: T0 + 10 })));
    const verdict = checkExecutable(granted, T0 + 10_000_000);
    expect(verdict).toEqual({
      executable: true,
      decidedAt: T0 + 10,
      actor: 'alice',
      executionDeadline: null,
    });
  });

  it('measures the execution window from the decision, not from the request', () => {
    const state = createApproval(spec({ executionWindowMs: 30_000 }));
    const granted = applied(apply(state, decide({ at: EXPIRES - 1_000 })));
    // requestedAt + 30_000 is long past; decidedAt + 30_000 is not.
    expect(T0 + 30_000 < T0 + 80_000).toBe(true);
    expect(checkExecutable(granted, T0 + 80_000).executable).toBe(true);
  });

  it('treats the execution deadline as inclusive', () => {
    const state = createApproval(spec({ executionWindowMs: 30_000 }));
    const granted = applied(apply(state, decide({ at: T0 + 1_000 })));
    expect(checkExecutable(granted, T0 + 31_000).executable).toBe(true);
    expect(checkExecutable(granted, T0 + 31_001).executable).toBe(false);
  });

  it('explains an execution window that closed', () => {
    const state = createApproval(spec({ executionWindowMs: 30_000 }));
    const granted = applied(apply(state, decide({ at: T0 + 1_000 })));
    const verdict = checkExecutable(granted, T0 + 33_000);
    expect(verdict.executable).toBe(false);
    if (verdict.executable) throw new Error('unreachable');
    expect(verdict.code).toBe('EXECUTION_WINDOW_CLOSED');
    expect(verdict.message).toContain('2000ms past');
  });

  it('refuses execution while the approval is still pending', () => {
    const verdict = checkExecutable(fresh(), T0 + 1_000);
    expect(verdict.executable).toBe(false);
    if (verdict.executable) throw new Error('unreachable');
    expect(verdict.code).toBe('NOT_DECIDED');
    expect(verdict.message).toContain('59000ms');
  });

  it('refuses execution when the window lapsed with no decision', () => {
    const verdict = checkExecutable(fresh(), EXPIRES + 1);
    expect(verdict.executable).toBe(false);
    if (verdict.executable) throw new Error('unreachable');
    expect(verdict.code).toBe('LAPSED_UNDECIDED');
    expect(verdict.message).toContain('no decision recorded');
  });

  it('refuses execution after a denial and after a revocation', () => {
    const denied = applied(apply(fresh(), decide({ kind: 'deny', reason: 'amount over limit' })));
    const deniedVerdict = checkExecutable(denied, T0 + 2_000);
    expect(deniedVerdict.executable).toBe(false);
    if (deniedVerdict.executable) throw new Error('unreachable');
    expect(deniedVerdict.code).toBe('DENIED');
    expect(deniedVerdict.message).toContain('amount over limit');

    const revoked = applied(apply(applied(apply(fresh(), decide())), revoke()));
    const revokedVerdict = checkExecutable(revoked, T0 + 6_000);
    expect(revokedVerdict.executable).toBe(false);
    if (revokedVerdict.executable) throw new Error('unreachable');
    expect(revokedVerdict.code).toBe('REVOKED');
  });
});

describe('remaining time', () => {
  it('counts down to the decision deadline and never goes negative', () => {
    const pending = fresh();
    expect(remainingDecisionMs(pending, T0)).toBe(WINDOW);
    expect(remainingDecisionMs(pending, EXPIRES)).toBe(0);
    expect(remainingDecisionMs(pending, EXPIRES + 1)).toBeNull();
  });

  it('stops counting once a decision or revocation settles the question', () => {
    const granted = applied(apply(fresh(), decide()));
    expect(remainingDecisionMs(granted, T0 + 2_000)).toBeNull();
    const revoked = applied(apply(granted, revoke()));
    expect(remainingDecisionMs(revoked, T0 + 6_000)).toBeNull();
  });

  it('reports execution time left only while a live grant is bounded', () => {
    const unbounded = applied(apply(fresh(), decide({ at: T0 + 1_000 })));
    expect(remainingExecutionMs(unbounded, T0 + 2_000)).toBeNull();

    const bounded = applied(
      apply(createApproval(spec({ executionWindowMs: 30_000 })), decide({ at: T0 + 1_000 })),
    );
    expect(remainingExecutionMs(bounded, T0 + 2_000)).toBe(29_000);
    expect(remainingExecutionMs(bounded, T0 + 31_000)).toBe(0);
    expect(remainingExecutionMs(bounded, T0 + 31_001)).toBeNull();
  });
});
