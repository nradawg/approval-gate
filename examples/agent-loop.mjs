// Run with: npm run build && node examples/agent-loop.mjs
//
// One turn of an agent loop with a human in it. No network: the model's turn is
// a literal in the shape the Anthropic Messages API returns.
import { ToolCallGate, refusalResult, systemClock } from '../dist/index.js';

const tools = {
  refund: async ({ customer, amount }) => `refunded ${amount} to customer ${customer}`,
};

const assistantTurn = {
  role: 'assistant',
  content: [
    { type: 'text', text: 'I will refund the duplicate charge.' },
    { type: 'tool_use', id: 'toolu_01', name: 'refund', input: { customer: 88, amount: 240 } },
  ],
};

const call = assistantTurn.content.find((block) => block.type === 'tool_use');

// 1. Open an approval for exactly this call and persist the snapshot.
const opened = ToolCallGate.open(call, { decisionWindowMs: 15 * 60_000, executionWindowMs: 60_000 }, systemClock);
const stored = JSON.stringify(opened.snapshot());
console.log('awaiting approval for:', opened.snapshot().approval.subject);

// 2. Later, possibly in another process, the human's decision arrives.
const gate = ToolCallGate.restore(JSON.parse(stored), systemClock);
gate.decide({ commandId: 'delivery_1', kind: 'approve', actor: 'alice' });

// 3. The executor presents the call it is about to run.
async function execute(block) {
  const verdict = gate.authorize(block);
  if (!verdict.executable) return refusalResult(block, verdict);
  return { type: 'tool_result', tool_use_id: block.id, content: await tools[block.name](block.input) };
}

console.log(await execute(call));

// The same approval does not cover a call that changed after the human saw it.
console.log(await execute({ ...call, input: { customer: 88, amount: 2400 } }));
