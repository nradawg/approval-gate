import { describe, expect, it } from 'vitest';
import { ApprovalError, ApprovalGate, frozenClock, statusAt, systemClock } from '../src/index.js';
import type { Clock } from '../src/index.js';
import { EXPIRES, T0, WINDOW } from './helpers.js';

function countingClock(): { clock: Clock; reads: () => number; set: (t: number) => void } {
  let now = T0;
  let reads = 0;
  return {
    clock: () => {
      reads += 1;
      return now;
    },
    reads: () => reads,
    set: (t: number) => {
      now = t;
    },
  };
}

const gateSpec = { id: 'apr_7', subject: 'delete the staging bucket', decisionWindowMs: WINDOW };

describe('clock injection', () => {
  it('stamps the request from the clock exactly once when requestedAt is omitted', () => {
    const { clock, reads } = countingClock();
    const gate = ApprovalGate.open(gateSpec, clock);
    expect(reads()).toBe(1);
    expect(gate.snapshot().requestedAt).toBe(T0);
    expect(gate.snapshot().expiresAt).toBe(EXPIRES);
  });

  it('prefers an explicit requestedAt over the clock', () => {
    const { clock, reads } = countingClock();
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: 5_000 }, clock);
    expect(reads()).toBe(0);
    expect(gate.snapshot().requestedAt).toBe(5_000);
  });

  it('reads the clock once per single-view method', () => {
    const { clock, reads, set } = countingClock();
    const gate = ApprovalGate.open(gateSpec, clock);
    const before = reads();
    gate.status();
    expect(reads()).toBe(before + 1);
    set(T0 + 10);
    gate.canExecute();
    expect(reads()).toBe(before + 2);
  });

  it('computes every derived view from a single reading in observe()', () => {
    const { clock, reads } = countingClock();
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, clock);
    const before = reads();
    const observation = gate.observe();
    expect(reads()).toBe(before + 1);
    expect(observation.now).toBe(T0);
    expect(observation.status).toBe('pending');
    expect(observation.execution.executable).toBe(false);
    expect(observation.remainingDecisionMs).toBe(WINDOW);
    expect(observation.remainingExecutionMs).toBeNull();
  });

  it('cannot report a pending status alongside an execution verdict from a later instant', () => {
    // A clock that advances on every read is the shape of the straddle bug: one read
    // lands inside the window and the next lands outside it.
    let calls = 0;
    const drifting: Clock = () => (calls++ === 0 ? EXPIRES : EXPIRES + 1);
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, drifting);
    const observation = gate.observe();
    const execution = observation.execution;
    expect(execution.executable).toBe(false);
    if (execution.executable) throw new Error('unreachable');
    // Both views agree because they came from one reading.
    expect(observation.status).toBe('pending');
    expect(execution.code).toBe('NOT_DECIDED');
  });

  it('refuses a clock that is not a function', () => {
    expect(() => ApprovalGate.open(gateSpec, 'now' as unknown as Clock)).toThrow(ApprovalError);
    expect(() => ApprovalGate.open(gateSpec, 'now' as unknown as Clock)).toThrow(/requires a clock function/);
  });

  it('refuses a clock that returns NaN rather than letting approvals never expire', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, () => Number.NaN);
    expect(() => gate.status()).toThrow(/silently never expire/);
  });

  it('refuses a clock that returns a non-number', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, (() => '2026') as unknown as Clock);
    expect(() => gate.observe()).toThrow(ApprovalError);
  });

  it('exposes a system clock and a frozen clock', () => {
    expect(typeof systemClock()).toBe('number');
    expect(frozenClock(1_234)()).toBe(1_234);
    expect(frozenClock(1_234)()).toBe(1_234);
  });
});

describe('gate commands', () => {
  it('stamps a decision from the clock when no timestamp is supplied', () => {
    const { clock, set } = countingClock();
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, clock);
    set(T0 + 2_000);
    const result = gate.decide({ commandId: 'cmd_a', kind: 'approve', actor: 'alice' });
    expect(result.outcome).toBe('applied');
    expect(gate.snapshot().decision?.decidedAt).toBe(T0 + 2_000);
  });

  it('prefers the supplied decision timestamp over the clock, so queue latency is not charged', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, frozenClock(EXPIRES + 30_000));
    expect(gate.status()).toBe('expired');
    const result = gate.decide({
      commandId: 'cmd_a',
      kind: 'approve',
      actor: 'alice',
      at: EXPIRES - 5,
    });
    expect(result.outcome).toBe('applied');
    expect(gate.status()).toBe('approved');
    expect(gate.canExecute().executable).toBe(true);
  });

  it('refuses a decision the clock stamps past the deadline', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, frozenClock(EXPIRES + 1));
    const result = gate.decide({ commandId: 'cmd_a', kind: 'approve', actor: 'alice' });
    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') throw new Error('unreachable');
    expect(result.reason).toBe('DECISION_WINDOW_CLOSED');
    expect(gate.status()).toBe('expired');
  });

  it('advances its own state and keeps refused commands out of it', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, frozenClock(T0 + 1_000));
    gate.decide({ commandId: 'cmd_a', kind: 'approve', actor: 'alice' });
    const afterGrant = gate.snapshot();
    const conflicting = gate.decide({ commandId: 'cmd_b', kind: 'deny', actor: 'bob' });
    expect(conflicting.outcome).toBe('refused');
    expect(gate.snapshot()).toBe(afterGrant);
  });

  it('revokes through the gate and reports the verdict', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, frozenClock(T0 + 1_000));
    gate.decide({ commandId: 'cmd_a', kind: 'approve', actor: 'alice' });
    const result = gate.revoke({ commandId: 'cmd_b', actor: 'bob', reason: 'bucket still in use' });
    expect(result.outcome).toBe('applied');
    expect(gate.status()).toBe('revoked');
    const verdict = gate.canExecute();
    expect(verdict.executable).toBe(false);
    if (verdict.executable) throw new Error('unreachable');
    expect(verdict.message).toContain('bucket still in use');
  });

  it('returns duplicate for a redelivered gate command', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, frozenClock(T0 + 1_000));
    const command = { commandId: 'cmd_a', kind: 'approve' as const, actor: 'alice', at: T0 + 1_000 };
    expect(gate.decide(command).outcome).toBe('applied');
    expect(gate.decide(command).outcome).toBe('duplicate');
  });

  it('restores from a persisted snapshot and keeps observing consistently', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0, executionWindowMs: 10_000 }, frozenClock(T0));
    gate.decide({ commandId: 'cmd_a', kind: 'approve', actor: 'alice', at: T0 + 1_000 });
    const persisted = JSON.parse(JSON.stringify(gate.snapshot())) as ReturnType<typeof gate.snapshot>;

    const later = ApprovalGate.restore(persisted, frozenClock(T0 + 9_000));
    expect(later.status()).toBe('approved');
    expect(later.canExecute().executable).toBe(true);

    const muchLater = ApprovalGate.restore(persisted, frozenClock(T0 + 12_000));
    expect(muchLater.status()).toBe('approved');
    expect(muchLater.canExecute().executable).toBe(false);
  });

  it('produces a state a bare observer reads identically', () => {
    const gate = ApprovalGate.open({ ...gateSpec, requestedAt: T0 }, frozenClock(T0 + 1_000));
    gate.decide({ commandId: 'cmd_a', kind: 'approve', actor: 'alice' });
    expect(gate.explain()).toContain('approved at');
    expect(statusAt(gate.snapshot(), EXPIRES + 1_000_000)).toBe('approved');
  });
});
