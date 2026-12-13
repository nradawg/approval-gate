import { createHash } from 'node:crypto';
import { ApprovalGate, type DecideInput, type Observation, type RevokeInput } from './gate.js';
import {
  ApprovalError,
  type ApplyResult,
  type ApprovalState,
  type Clock,
  type ExecutionVerdict,
  type NotExecutableCode,
} from './types.js';

/**
 * An approval bound to one tool call.
 *
 * `ApprovalGate` answers "was this approved, and is the grant still usable". In
 * an agent loop that is half the question. The other half is "is the thing about
 * to run the thing that was approved", and a free-text `subject` cannot answer
 * it: a human approves `refund(amount: 240)`, the model is re-sampled or the
 * pending call is rebuilt from a transcript, and the executor runs
 * `refund(amount: 2400)` under a grant that reads `approved`.
 *
 * So the approval records a digest of the call it was opened for, and
 * `authorize` takes the call that is about to run and compares. This file holds
 * no clock: every reading goes through the `ApprovalGate` it wraps.
 */

export type ToolCallProvider = 'anthropic' | 'openai-chat' | 'openai-responses' | 'plain';

/** A tool call in this library's own shape. `args` is any JSON value. */
export interface ToolCall {
  callId: string;
  name: string;
  args: unknown;
}

export interface NormalizedToolCall extends ToolCall {
  /** Which wire shape the call arrived in, so a refusal can be sent back in the same one. */
  provider: ToolCallProvider;
}

export interface ToolCallBinding {
  callId: string;
  name: string;
  /** SHA-256 over the canonical JSON of the arguments, hex. */
  argsDigest: string;
}

export interface ToolCallGateSpec {
  decisionWindowMs: number;
  executionWindowMs?: number;
  requestedAt?: number;
  /** Defaults to the call id. */
  id?: string;
  /** Defaults to the tool name followed by its canonical arguments, truncated. */
  subject?: string;
}

export interface ToolCallGateSnapshot {
  approval: ApprovalState;
  binding: ToolCallBinding;
}

export type ToolCallMismatch = 'callId' | 'name' | 'args';

export type ToolCallVerdict =
  | Extract<ExecutionVerdict, { executable: true }>
  | { executable: false; code: NotExecutableCode; message: string }
  | { executable: false; code: 'CALL_MISMATCH'; mismatch: ToolCallMismatch; message: string };

const SUBJECT_LIMIT = 200;

/**
 * Accept the shapes tool calls actually arrive in.
 *
 * - Anthropic Messages API content block: `{ type: 'tool_use', id, name, input }`
 * - OpenAI Chat Completions: `{ id, type: 'function', function: { name, arguments } }`
 * - OpenAI Responses API: `{ type: 'function_call', call_id, name, arguments }`
 * - This library's own: `{ callId, name, args }`
 *
 * OpenAI sends `arguments` as a JSON string. It is parsed here, and a string
 * that does not parse throws rather than being bound as an opaque string: a
 * model that emitted truncated JSON has not produced a call anyone can approve.
 */
export function readToolCall(raw: unknown): NormalizedToolCall {
  if (!isRecord(raw)) {
    throw invalid(`A tool call must be an object, received ${raw === null ? 'null' : typeof raw}.`);
  }
  if (raw['type'] === 'tool_use') {
    return {
      provider: 'anthropic',
      callId: requireString(raw['id'], 'id', 'Anthropic tool_use block'),
      name: requireString(raw['name'], 'name', 'Anthropic tool_use block'),
      args: raw['input'] === undefined ? {} : raw['input'],
    };
  }
  if (raw['type'] === 'function_call') {
    return {
      provider: 'openai-responses',
      callId: requireString(raw['call_id'], 'call_id', 'OpenAI Responses function_call item'),
      name: requireString(raw['name'], 'name', 'OpenAI Responses function_call item'),
      args: parseArguments(raw['arguments'], 'OpenAI Responses function_call item'),
    };
  }
  if (isRecord(raw['function'])) {
    return {
      provider: 'openai-chat',
      callId: requireString(raw['id'], 'id', 'OpenAI tool call'),
      name: requireString(raw['function']['name'], 'function.name', 'OpenAI tool call'),
      args: parseArguments(raw['function']['arguments'], 'OpenAI tool call'),
    };
  }
  if ('callId' in raw) {
    return {
      provider: 'plain',
      callId: requireString(raw['callId'], 'callId', 'tool call'),
      name: requireString(raw['name'], 'name', 'tool call'),
      args: raw['args'] === undefined ? {} : raw['args'],
    };
  }
  throw invalid(
    `Unrecognised tool call shape with keys [${Object.keys(raw).join(', ')}]. Expected an Anthropic ` +
      `tool_use block, an OpenAI tool call, an OpenAI Responses function_call item, or ` +
      `{ callId, name, args }.`,
  );
}

/**
 * JSON with object keys sorted at every depth, so two encodings of the same
 * arguments produce the same string. Array order is kept, because it is meaning.
 *
 * Values JSON cannot represent throw instead of being dropped. `JSON.stringify`
 * turns NaN into `null` and omits `undefined` properties, which would let two
 * different argument objects share a digest.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, '$', new Set());
}

function encode(value: unknown, path: string, ancestors: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw invalid(`Tool call arguments contain ${String(value)} at ${path}, which JSON cannot represent.`);
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw invalid(`Tool call arguments contain a ${typeof value} at ${path}, which JSON cannot represent.`);
  }
  const object = value as object;
  if (ancestors.has(object)) throw invalid(`Tool call arguments contain a cycle at ${path}.`);
  ancestors.add(object);
  let out: string;
  if (Array.isArray(object)) {
    out = `[${object.map((item, i) => encode(item, `${path}[${i}]`, ancestors)).join(',')}]`;
  } else {
    const record = object as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    out = `{${keys.map((k) => `${JSON.stringify(k)}:${encode(record[k], `${path}.${k}`, ancestors)}`).join(',')}}`;
  }
  ancestors.delete(object);
  return out;
}

/** The binding an approval records for a call. Accepts any shape `readToolCall` does. */
export function bindToolCall(raw: unknown): ToolCallBinding {
  const call = readToolCall(raw);
  return { callId: call.callId, name: call.name, argsDigest: digest(canonicalJson(call.args)) };
}

/** Which part of `raw` differs from the bound call, or null when it is the same call. */
export function toolCallMismatch(binding: ToolCallBinding, raw: unknown): ToolCallMismatch | null {
  const candidate = bindToolCall(raw);
  if (candidate.callId !== binding.callId) return 'callId';
  if (candidate.name !== binding.name) return 'name';
  if (candidate.argsDigest !== binding.argsDigest) return 'args';
  return null;
}

/**
 * A refusal in the shape the provider expects back, so the loop can append it and
 * let the model see why the tool did not run instead of stalling on a missing result.
 */
export function refusalResult(raw: unknown, verdict: ToolCallVerdict): Record<string, unknown> {
  if (verdict.executable) {
    throw invalid(`refusalResult was given an executable verdict. Run the tool and return its real result instead.`);
  }
  const call = readToolCall(raw);
  const text = `Tool call ${call.name} was not executed (${verdict.code}). ${verdict.message}`;
  switch (call.provider) {
    case 'anthropic':
      return { type: 'tool_result', tool_use_id: call.callId, content: text, is_error: true };
    case 'openai-chat':
      return { role: 'tool', tool_call_id: call.callId, content: text };
    case 'openai-responses':
      return { type: 'function_call_output', call_id: call.callId, output: text };
    case 'plain':
      return { callId: call.callId, name: call.name, error: text };
  }
}

export class ToolCallGate {
  readonly #gate: ApprovalGate;
  readonly #binding: ToolCallBinding;

  private constructor(gate: ApprovalGate, binding: ToolCallBinding) {
    this.#gate = gate;
    this.#binding = binding;
  }

  /** Open an approval for exactly this call. */
  static open(raw: unknown, spec: ToolCallGateSpec, clock: Clock): ToolCallGate {
    const call = readToolCall(raw);
    const canonical = canonicalJson(call.args);
    const binding = { callId: call.callId, name: call.name, argsDigest: digest(canonical) };
    const gate = ApprovalGate.open(
      {
        id: spec.id ?? call.callId,
        subject: spec.subject ?? truncate(`${call.name} ${canonical}`),
        decisionWindowMs: spec.decisionWindowMs,
        ...(spec.executionWindowMs !== undefined ? { executionWindowMs: spec.executionWindowMs } : {}),
        ...(spec.requestedAt !== undefined ? { requestedAt: spec.requestedAt } : {}),
      },
      clock,
    );
    return new ToolCallGate(gate, binding);
  }

  static restore(snapshot: ToolCallGateSnapshot, clock: Clock): ToolCallGate {
    const binding = snapshot?.binding;
    if (
      !isRecord(binding) ||
      typeof binding['callId'] !== 'string' ||
      typeof binding['name'] !== 'string' ||
      typeof binding['argsDigest'] !== 'string'
    ) {
      throw invalid(
        `Cannot restore a tool call gate without its binding. A gate restored with no binding would ` +
          `authorize any call, so the snapshot must carry { callId, name, argsDigest }.`,
      );
    }
    return new ToolCallGate(ApprovalGate.restore(snapshot.approval, clock), {
      callId: binding['callId'],
      name: binding['name'],
      argsDigest: binding['argsDigest'],
    });
  }

  /** Safe to persist as JSON; `restore` round-trips it. */
  snapshot(): ToolCallGateSnapshot {
    return { approval: this.#gate.snapshot(), binding: { ...this.#binding } };
  }

  decide(input: DecideInput): ApplyResult {
    return this.#gate.decide(input);
  }

  revoke(input: RevokeInput): ApplyResult {
    return this.#gate.revoke(input);
  }

  observe(): Observation {
    return this.#gate.observe();
  }

  /**
   * May this call run, right now, under this approval?
   *
   * The call is compared before the clock is read. A different call is refused
   * whatever the approval's status, and the refusal names which part differs. The
   * call id is part of the comparison: one approval covers one call, so the same
   * arguments under a new id are a new call and need their own approval.
   */
  authorize(raw: unknown): ToolCallVerdict {
    const mismatch = toolCallMismatch(this.#binding, raw);
    if (mismatch !== null) {
      return {
        executable: false,
        code: 'CALL_MISMATCH',
        mismatch,
        message:
          `Approval ${this.#gate.snapshot().id} was opened for call ${this.#binding.callId} to ` +
          `${this.#binding.name}, and the call presented differs in its ${MISMATCH_WORDS[mismatch]}. ` +
          `An approval covers the exact call a human saw; open a new approval for this one.`,
      };
    }
    return this.#gate.canExecute();
  }
}

const MISMATCH_WORDS: Record<ToolCallMismatch, string> = {
  callId: 'call id',
  name: 'tool name',
  args: 'arguments',
};

function digest(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function truncate(subject: string): string {
  return subject.length <= SUBJECT_LIMIT ? subject : `${subject.slice(0, SUBJECT_LIMIT - 1)}…`;
}

function parseArguments(value: unknown, where: string): unknown {
  if (value === undefined || value === '') return {};
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw invalid(
      `The arguments of this ${where} are not valid JSON (${error instanceof Error ? error.message : String(error)}). ` +
        `A call whose arguments cannot be read cannot be shown to an approver, so it cannot be approved.`,
    );
  }
}

function requireString(value: unknown, field: string, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid(`${where} is missing a non-empty string \`${field}\`, received ${value === null ? 'null' : typeof value}.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): ApprovalError {
  return new ApprovalError('INVALID_COMMAND', message);
}
