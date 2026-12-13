import { describe, expect, it } from 'vitest';
import {
  ApprovalError,
  ToolCallGate,
  bindToolCall,
  canonicalJson,
  frozenClock,
  readToolCall,
  refusalResult,
  toolCallMismatch,
} from '../src/index.js';
import type { Clock } from '../src/index.js';
import { T0, WINDOW } from './helpers.js';

const anthropic = { type: 'tool_use', id: 'toolu_01', name: 'refund', input: { customer: 88, amount: 240 } };
const openaiChat = {
  id: 'call_01',
  type: 'function',
  function: { name: 'refund', arguments: '{"customer":88,"amount":240}' },
};
const openaiResponses = {
  type: 'function_call',
  id: 'fc_01',
  call_id: 'call_02',
  name: 'refund',
  arguments: '{"amount": 240, "customer": 88}',
};

function movableClock(): { clock: Clock; set: (t: number) => void; reads: () => number } {
  let now = T0;
  let reads = 0;
  return {
    clock: () => {
      reads += 1;
      return now;
    },
    set: (t) => {
      now = t;
    },
    reads: () => reads,
  };
}

function approved(raw: unknown, clock: Clock = frozenClock(T0), executionWindowMs?: number): ToolCallGate {
  const gate = ToolCallGate.open(
    raw,
    { decisionWindowMs: WINDOW, ...(executionWindowMs !== undefined ? { executionWindowMs } : {}) },
    clock,
  );
  expect(gate.decide({ commandId: 'cmd_1', kind: 'approve', actor: 'alice', at: T0 + 1_000 }).outcome).toBe('applied');
  return gate;
}

describe('readToolCall', () => {
  it('reads an Anthropic tool_use block', () => {
    expect(readToolCall(anthropic)).toEqual({
      provider: 'anthropic',
      callId: 'toolu_01',
      name: 'refund',
      args: { customer: 88, amount: 240 },
    });
  });

  it('reads an OpenAI Chat Completions tool call and parses its arguments string', () => {
    expect(readToolCall(openaiChat)).toEqual({
      provider: 'openai-chat',
      callId: 'call_01',
      name: 'refund',
      args: { customer: 88, amount: 240 },
    });
  });

  it('reads an OpenAI Responses function_call item by call_id, not by item id', () => {
    expect(readToolCall(openaiResponses).callId).toBe('call_02');
    expect(readToolCall(openaiResponses).provider).toBe('openai-responses');
  });

  it('reads the plain shape and treats absent arguments as an empty object', () => {
    expect(readToolCall({ callId: 'c1', name: 'ping' })).toEqual({ provider: 'plain', callId: 'c1', name: 'ping', args: {} });
    expect(readToolCall({ id: 'c2', type: 'function', function: { name: 'ping', arguments: '' } }).args).toEqual({});
  });

  it('throws on arguments that are not valid JSON instead of binding the raw string', () => {
    const truncated = { id: 'call_9', type: 'function', function: { name: 'refund', arguments: '{"amount": 24' } };
    expect(() => readToolCall(truncated)).toThrow(ApprovalError);
  });

  it.each([null, 'refund', 42, [], {}, { type: 'tool_use', name: 'refund' }, { type: 'tool_use', id: '', name: 'x' }])(
    'throws on %j',
    (raw) => {
      expect(() => readToolCall(raw)).toThrow(ApprovalError);
    },
  );
});

describe('canonicalJson', () => {
  it('sorts keys at every depth and keeps array order', () => {
    expect(canonicalJson({ b: [3, { z: 1, a: 2 }], a: null })).toBe('{"a":null,"b":[3,{"a":2,"z":1}]}');
  });

  it('refuses values JSON.stringify would silently change', () => {
    expect(() => canonicalJson({ amount: Number.NaN })).toThrow(ApprovalError);
    expect(() => canonicalJson({ amount: undefined })).toThrow(ApprovalError);
    expect(() => canonicalJson({ amount: 10n })).toThrow(ApprovalError);
  });

  it('refuses a cycle but allows the same object in two places', () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/cycle/);
  });

  it('does not let a key containing a quote collide with a nested structure', () => {
    expect(canonicalJson({ 'a":{"b': 1 })).not.toBe(canonicalJson({ a: { b: 1 } }));
  });
});

describe('binding', () => {
  it('is independent of key order and whitespace in the arguments', () => {
    const a = bindToolCall({ callId: 'c', name: 'refund', args: { customer: 88, amount: 240 } });
    const b = bindToolCall({ id: 'c', type: 'function', function: { name: 'refund', arguments: '{ "amount":240,\n"customer":88 }' } });
    expect(a).toEqual(b);
  });

  it('distinguishes 240 from "240" and from 2400', () => {
    const base = bindToolCall({ callId: 'c', name: 'refund', args: { amount: 240 } });
    expect(bindToolCall({ callId: 'c', name: 'refund', args: { amount: '240' } }).argsDigest).not.toBe(base.argsDigest);
    expect(bindToolCall({ callId: 'c', name: 'refund', args: { amount: 2400 } }).argsDigest).not.toBe(base.argsDigest);
  });

  it('names the part that differs', () => {
    const binding = bindToolCall(anthropic);
    expect(toolCallMismatch(binding, anthropic)).toBeNull();
    expect(toolCallMismatch(binding, { ...anthropic, id: 'toolu_02' })).toBe('callId');
    expect(toolCallMismatch(binding, { ...anthropic, name: 'refund_all' })).toBe('name');
    expect(toolCallMismatch(binding, { ...anthropic, input: { customer: 88, amount: 2400 } })).toBe('args');
  });
});

describe('ToolCallGate', () => {
  it('derives id and subject from the call', () => {
    const gate = ToolCallGate.open(anthropic, { decisionWindowMs: WINDOW }, frozenClock(T0));
    const { approval, binding } = gate.snapshot();
    expect(approval.id).toBe('toolu_01');
    expect(approval.subject).toBe('refund {"amount":240,"customer":88}');
    expect(binding.callId).toBe('toolu_01');
    expect(binding.argsDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('truncates a derived subject but still binds the full arguments', () => {
    const big = { callId: 'c', name: 'write', args: { body: 'x'.repeat(5_000), tail: 1 } };
    const gate = approved(big);
    expect(gate.snapshot().approval.subject.length).toBe(200);
    expect(gate.authorize(big).executable).toBe(true);
    const verdict = gate.authorize({ ...big, args: { body: 'x'.repeat(5_000), tail: 2 } });
    expect(verdict).toMatchObject({ executable: false, code: 'CALL_MISMATCH', mismatch: 'args' });
  });

  it('is not executable before a decision', () => {
    const gate = ToolCallGate.open(anthropic, { decisionWindowMs: WINDOW }, frozenClock(T0));
    expect(gate.authorize(anthropic)).toMatchObject({ executable: false, code: 'NOT_DECIDED' });
  });

  it('authorizes the approved call and reads the clock once', () => {
    const { clock, reads } = movableClock();
    const gate = approved(anthropic, clock);
    const before = reads();
    expect(gate.authorize(anthropic)).toMatchObject({ executable: true, actor: 'alice' });
    expect(reads() - before).toBe(1);
  });

  it('refuses an approved call whose arguments changed after approval', () => {
    const gate = approved(anthropic);
    const tampered = { ...anthropic, input: { customer: 88, amount: 2400 } };
    const verdict = gate.authorize(tampered);
    expect(verdict).toMatchObject({ executable: false, code: 'CALL_MISMATCH', mismatch: 'args' });
    if (!verdict.executable) expect(verdict.message).toContain('toolu_01');
  });

  it('refuses the same arguments under a different call id or tool name', () => {
    const gate = approved(anthropic);
    expect(gate.authorize({ ...anthropic, id: 'toolu_99' })).toMatchObject({ code: 'CALL_MISMATCH', mismatch: 'callId' });
    expect(gate.authorize({ ...anthropic, name: 'refund_v2' })).toMatchObject({ code: 'CALL_MISMATCH', mismatch: 'name' });
  });

  it('does not read the clock to refuse a mismatched call', () => {
    const { clock, reads } = movableClock();
    const gate = approved(anthropic, clock);
    const before = reads();
    gate.authorize({ ...anthropic, input: {} });
    expect(reads()).toBe(before);
  });

  it('honours denial, revocation and the execution window for the matching call', () => {
    const denied = ToolCallGate.open(anthropic, { decisionWindowMs: WINDOW }, frozenClock(T0));
    denied.decide({ commandId: 'd', kind: 'deny', actor: 'alice', at: T0 + 1 });
    expect(denied.authorize(anthropic)).toMatchObject({ executable: false, code: 'DENIED' });

    const { clock, set } = movableClock();
    const windowed = approved(anthropic, clock, 10_000);
    set(T0 + 11_000);
    expect(windowed.authorize(anthropic).executable).toBe(true);
    set(T0 + 11_001);
    expect(windowed.authorize(anthropic)).toMatchObject({ executable: false, code: 'EXECUTION_WINDOW_CLOSED' });

    const revoked = approved(anthropic);
    revoked.revoke({ commandId: 'r', actor: 'bob', reason: 'wrong customer', at: T0 + 2_000 });
    expect(revoked.authorize(anthropic)).toMatchObject({ executable: false, code: 'REVOKED' });
  });

  it('round-trips through JSON with the binding intact', () => {
    const gate = approved(openaiChat);
    const restored = ToolCallGate.restore(JSON.parse(JSON.stringify(gate.snapshot())), frozenClock(T0 + 5_000));
    expect(restored.authorize(openaiChat).executable).toBe(true);
    const tampered = { ...openaiChat, function: { name: 'refund', arguments: '{"customer":88,"amount":2400}' } };
    expect(restored.authorize(tampered)).toMatchObject({ code: 'CALL_MISMATCH', mismatch: 'args' });
    expect(restored.observe().status).toBe('approved');
  });

  it('refuses to restore a snapshot that lost its binding', () => {
    const { approval } = approved(anthropic).snapshot();
    expect(() => ToolCallGate.restore({ approval } as never, frozenClock(T0))).toThrow(ApprovalError);
    expect(() => ToolCallGate.restore({ approval, binding: { callId: 'x' } } as never, frozenClock(T0))).toThrow(ApprovalError);
  });

  it('matches a call approved in one wire shape and presented in another', () => {
    const gate = approved({ callId: 'call_01', name: 'refund', args: { amount: 240, customer: 88 } });
    expect(gate.authorize(openaiChat).executable).toBe(true);
  });
});

describe('refusalResult', () => {
  const gate = ToolCallGate.open(anthropic, { decisionWindowMs: WINDOW }, frozenClock(T0));
  gate.decide({ commandId: 'd', kind: 'deny', actor: 'alice', at: T0 + 1, reason: 'over the refund limit' });

  it('answers an Anthropic tool_use with an error tool_result', () => {
    const result = refusalResult(anthropic, gate.authorize(anthropic));
    expect(result).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_01', is_error: true });
    expect(String(result['content'])).toContain('DENIED');
  });

  it('answers OpenAI calls in their own shapes', () => {
    const verdict = gate.authorize(anthropic);
    expect(refusalResult(openaiChat, verdict)).toMatchObject({ role: 'tool', tool_call_id: 'call_01' });
    expect(refusalResult(openaiResponses, verdict)).toMatchObject({ type: 'function_call_output', call_id: 'call_02' });
    expect(refusalResult({ callId: 'c', name: 'refund', args: {} }, verdict)).toMatchObject({ callId: 'c', name: 'refund' });
  });

  it('throws when asked to build a refusal for an executable verdict', () => {
    const ok = approved(anthropic);
    expect(() => refusalResult(anthropic, ok.authorize(anthropic))).toThrow(ApprovalError);
  });
});
