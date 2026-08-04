import { expect } from 'vitest';
import type {
  ApplyResult,
  ApprovalSpec,
  ApprovalState,
  DecideCommand,
  RevokeCommand,
} from '../src/index.js';
import { createApproval } from '../src/index.js';

export const T0 = 1_700_000_000_000;
export const WINDOW = 60_000;
export const EXPIRES = T0 + WINDOW;

export function spec(overrides: Partial<ApprovalSpec> = {}): ApprovalSpec {
  return {
    id: 'apr_1',
    subject: 'refund 240.00 to customer 88',
    requestedAt: T0,
    decisionWindowMs: WINDOW,
    ...overrides,
  };
}

export function fresh(overrides: Partial<ApprovalSpec> = {}): ApprovalState {
  return createApproval(spec(overrides));
}

export function decide(overrides: Partial<DecideCommand> = {}): DecideCommand {
  return {
    type: 'decide',
    commandId: 'cmd_decide_1',
    kind: 'approve',
    actor: 'alice',
    at: T0 + 1_000,
    ...overrides,
  };
}

export function revoke(overrides: Partial<RevokeCommand> = {}): RevokeCommand {
  return {
    type: 'revoke',
    commandId: 'cmd_revoke_1',
    actor: 'bob',
    reason: 'customer withdrew the request',
    at: T0 + 5_000,
    ...overrides,
  };
}

/** Narrow an ApplyResult to the applied state, failing the test if it was refused. */
export function applied(result: ApplyResult): ApprovalState {
  if (result.outcome !== 'applied') {
    throw new Error(
      `expected the command to apply, got ${result.outcome}` +
        (result.outcome === 'refused' ? `: ${result.reason} ${result.message}` : ''),
    );
  }
  return result.state;
}

export function refusal(result: ApplyResult): { reason: string; message: string } {
  expect(result.outcome).toBe('refused');
  if (result.outcome !== 'refused') throw new Error('unreachable');
  return { reason: result.reason, message: result.message };
}
