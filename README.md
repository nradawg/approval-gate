# approval-gate

One approval, from request to execution: a deadline to decide, idempotent commands, revocation, and a clock that lives in exactly one place.

```ts
import { ApprovalGate, systemClock } from 'approval-gate';

const gate = ApprovalGate.open(
  {
    id: 'apr_7',
    subject: 'refund 240.00 to customer 88',
    decisionWindowMs: 15 * 60_000,   // how long the decider has
    executionWindowMs: 60 * 60_000,  // how long the grant stays usable, from the decision
  },
  systemClock,
);

// The decision arrived over a queue, so it carries the instant it was made.
const result = gate.decide({
  commandId: event.deliveryId,      // idempotency key
  kind: 'approve',
  actor: 'alice',
  at: event.decidedAt,
});

if (result.outcome === 'refused') log.warn(result.reason, result.message);

const verdict = gate.canExecute();
if (verdict.executable) await issueRefund();
else log.info(verdict.code, verdict.message);
```

## The four-line version has a race in it

```ts
function decide(approval, kind) {
  if (Date.now() > approval.expiresAt) return { ...approval, status: 'expired' };
  return { ...approval, status: kind === 'approve' ? 'approved' : 'denied', decidedAt: Date.now() };
}
```

Every problem below comes from those two `Date.now()` calls.

**The same approval is both approved and expired, depending on which code path runs first.** Almost every system that has approvals also has a sweeper: a job that walks pending records and marks the lapsed ones. The sweeper writes `status = 'expired'`. The handler above writes `status = 'approved'`. At an instant near the deadline both are correct about the clock they read, and the answer is whichever wrote last. Rerun the same two operations tomorrow in the other order and the audit log says something different about what was authorised.

**A decision is charged against the moment it was processed, not the moment it was made.** A human clicks approve four seconds before the deadline. The message spends six seconds in a queue. The handler reads its own clock, sees a time past the deadline, and rejects a decision that was made in time. Nothing is logged as an error because from the handler's point of view the window really had closed.

**The two `Date.now()` calls can straddle the deadline.** The check passes at `expiresAt - 1` and the record is stamped at `expiresAt + 1`, so the row that gets written is one the same function would have rejected.

**And the executor repeats the mistake at the other end.** Given an approval granted one second before the deadline, the obvious guard is `now <= approval.expiresAt`. Two seconds later that is false, so a valid grant is refused. This is the expensive half, because it fails in the direction that looks safe: the operator sees a permission error, not a bug, and files a ticket about the approval system being flaky.

## The clock is a parameter, everywhere

`createApproval` and `apply` are pure functions of their arguments. No file under `src/` except `gate.ts` can reach a clock, and the test suite asserts it by replacing `Date.now` with a function that throws and then running the whole lifecycle through it.

Time enters as data on a command:

```ts
apply(state, { type: 'decide', commandId: 'cmd_1', kind: 'approve', actor: 'alice', at: 1700000059999 });
```

`at` is when the decision was made. The reducer compares it against `expiresAt`, a value fixed when the approval was created. It never asks what time it is now, so queue latency cannot expire a valid decision, and replaying a command log a year later produces the identical state.

## Expiry is not an event

There is no `expire` command, and `apply` refuses one by name. Nobody causes expiry; it is a property of a timestamp and a deadline, and modelling it as a transition is what creates the race. `statusAt(state, now)` is a function, so a sweeper asking the question cannot change the answer:

```ts
statusAt(state, now) {
  if (state.revocation) return 'revoked';
  if (state.decision)   return state.decision.kind === 'approve' ? 'approved' : 'denied';
  return now > state.expiresAt ? 'expired' : 'pending';
}
```

The branch order is load-bearing. A recorded decision is checked before the deadline, so an approval decided inside its window keeps reading `approved` forever. Check the deadline first and the same approval reads `approved` at 9:59 and `expired` at 10:01 with nothing having happened in between.

The `>` is load-bearing too. The reducer accepts a decision at exactly `expiresAt`, so the view has to still read `pending` at exactly `expiresAt`. A half-open view over a closed reducer boundary is a millisecond during which the UI greys out a button the server would have honoured.

## Two deadlines, deliberately separate

`decisionWindowMs` bounds when a decision may be made. `executionWindowMs` bounds how long the resulting grant stays usable, and it is measured from `decision.decidedAt`:

```ts
const deadline = state.decision.decidedAt + state.executionWindowMs;
```

Not from `expiresAt`, which is the naive executor's bug, and not from `requestedAt`, which quietly shortens the window for anyone who decides late. A grant made one second before the decision deadline gets the same hour to be acted on as one made immediately.

The same separation is why revocation is still accepted after `expiresAt` when a decision exists. The decision deadline says nothing about how long a grant lives, so it must not bound the ability to take that grant away. Revoking an approval that lapsed *undecided* is refused instead: there is nothing to withdraw, and recording a revocation would credit an actor with an intervention that never happened.

## Idempotency, and the ambiguity it refuses

Every command carries a `commandId`. Redelivering one returns `{ outcome: 'duplicate' }` with the original event and the unchanged state, which is what an at-least-once broker needs.

Reusing an id with a *different* payload is refused rather than resolved. Treating it as a duplicate discards a real command; treating it as new lets one id stand for two different decisions in the audit log. Neither is a guess worth making silently.

Two ordering details make this work:

- **Idempotency is checked before ordering.** A broker can retry a decision from `t=500` after a revocation at `t=900` has committed. Check ordering first and that retry is refused as a backwards clock, which is a redelivery turned into a lost message.
- **Refused commands leave no trace.** Nothing enters the `seen` map unless it changed the state, so retrying a refused command gets the identical refusal instead of a duplicate.

The fingerprint distinguishes an absent reason from an empty one, because they produce different audit records, and joins fields with NUL so an actor named `alice x` with reason `y` cannot collide with an actor named `alice` with reason `x y`.

## Ordering is enforced, not assumed

Applied events must be non-decreasing in `at`. A command claiming an earlier instant than the last recorded event is refused with `CLOCK_WENT_BACKWARDS`, naming both timestamps, because inserting an event before one that downstream systems already acted on means the log no longer describes the order things happened in. Equal timestamps are fine; two things can happen in the same millisecond.

Observations do not advance the watermark. Calling `statusAt(state, farFuture)` leaves an earlier command perfectly applicable, which is the whole point of expiry not being an event.

## Structural errors throw, domain refusals do not

`apply` returns `{ outcome: 'refused', reason, message }` for anything the world decided: the window closed, it was already decided, it was revoked. A human clicking approve on a stale request is ordinary control flow and should not need a `try`.

Invalid input throws `ApprovalError`. NaN is the reason this distinction has teeth. Every comparison against NaN is false, so `at > expiresAt` is false for a NaN timestamp and an unguarded reducer *accepts* the decision, writes NaN into the state, and every later comparison reads as inside the window. A clock returning NaN would make approvals never expire, which is precisely the failure a deadline exists to prevent, so `readClock` checks it at the boundary.

Fractional milliseconds are refused for a smaller reason: `at === expiresAt` is an inclusive boundary and must not depend on float rounding.

## One clock read per operation

`ApprovalGate` is the only class that holds a `Clock`, and each method reads it exactly once. `observe()` exists because `status()` followed by `canExecute()` is two readings that can land on opposite sides of a deadline:

```ts
const { now, status, execution, remainingDecisionMs } = gate.observe();
```

Passing `at` explicitly to `decide()` overrides the clock, which is what you want for anything arriving over a queue or a webhook. Omit it only when the decision is being made right there.

## Approving a tool call, not a sentence

`subject` is prose for an audit log. In an agent loop the thing being approved is a tool call, and `approved` is only useful if it means *this* call. A human approves `refund(amount: 240)`, the turn is re-sampled or the pending call is rebuilt from a transcript, and the executor runs `refund(amount: 2400)` under a grant that still reads `approved`.

`ToolCallGate` opens an approval for one call and records a SHA-256 digest of its canonical arguments. The executor presents the call it is about to run:

```ts
import { ToolCallGate, refusalResult, systemClock } from 'approval-gate';

// `block` is an Anthropic tool_use content block, exactly as the API returned it.
const opened = ToolCallGate.open(block, { decisionWindowMs: 15 * 60_000, executionWindowMs: 60_000 }, systemClock);
await store.put(block.id, opened.snapshot());        // { approval, binding }, plain JSON

// ...the decision arrives, possibly in another process
const gate = ToolCallGate.restore(await store.get(block.id), systemClock);
gate.decide({ commandId: event.deliveryId, kind: 'approve', actor: 'alice', at: event.decidedAt });

const verdict = gate.authorize(block);
const result = verdict.executable
  ? { type: 'tool_result', tool_use_id: block.id, content: await run(block) }
  : refusalResult(block, verdict);                   // is_error tool_result the model can read
```

`authorize` returns the same verdict as `canExecute`, plus one more refusal: `CALL_MISMATCH`, with `mismatch` naming `callId`, `name` or `args`. The comparison runs before the clock is read, so a different call is refused whatever the approval's status.

**The shapes it reads are the ones that arrive.** `readToolCall` accepts an Anthropic `tool_use` block, an OpenAI Chat Completions tool call, an OpenAI Responses `function_call` item, or `{ callId, name, args }`. OpenAI sends `arguments` as a JSON string; it is parsed, and a string that does not parse throws, because a call nobody can read is not a call anybody can approve. `refusalResult` answers in the matching shape (`tool_result` with `is_error`, a `tool` message, or `function_call_output`), so a denied or lapsed call comes back to the model as a reason instead of a missing result.

**The digest is over canonical JSON.** Keys are sorted at every depth and array order is kept, so `{"amount":240,"customer":88}` and `{ "customer": 88, "amount": 240 }` are the same call while `240` and `"240"` are not. Values `JSON.stringify` would quietly change (`NaN` to `null`, a dropped `undefined`) throw instead, since each one is a way for two different argument objects to share a digest.

**The call id is part of the binding.** One approval covers one call. The same arguments under a new id are a new call, which is what makes "approve this refund" different from "approve refunds shaped like this".

`examples/agent-loop.mjs` runs the whole exchange without a network: `npm run build && node examples/agent-loop.mjs`.

## Known limitations

**A tool-call binding covers the call, not the world.** It says the name and arguments are the ones a human saw. It does not say the tool behind that name is the same code, or that the record the arguments point at has not changed since. Integers beyond 2^53 in an OpenAI `arguments` string lose precision in `JSON.parse` before the digest is taken, so two such values can bind identically; pass large ids as strings.

**One approval, one decider.** There is no quorum, no M-of-N, no delegation and no escalation. Two `decide` commands with different ids are a conflict, not a tally. Modelling approvals that need several signatures on top of this means one gate per signature plus your own aggregation.

**The command log grows without bound inside the state.** `log` and `seen` are kept in full for audit and idempotency. For a single approval with a handful of commands that is nothing, but do not use one state object as a general-purpose event store.

**Ordering is enforced per approval, using caller-supplied timestamps.** If two deciders' clocks disagree by more than the delivery delay between them, the later-arriving command is refused as backwards rather than reordered. The module cannot tell a genuinely out-of-order delivery from a skewed clock, and it refuses instead of guessing. Use one timestamp source per approval.

**Persistence and concurrency are yours.** `snapshot()` and `restore()` round-trip through JSON, but nothing here prevents two processes from loading the same state, applying different commands, and both writing. Serialise writes per approval id, with a compare-and-swap on the stored state or a row lock.

**Timestamps are integer epoch milliseconds.** No monotonic-clock support, no duration type, no timezone handling. A system clock that jumps backwards across a restart produces `CLOCK_WENT_BACKWARDS` refusals, which is the honest outcome but still an outage.

## Test

```bash
npm install
npm test   # 124 tests: the expiry race, execution windows, idempotent redelivery, ordering, malformed input, tool-call binding
```

## License

MIT
