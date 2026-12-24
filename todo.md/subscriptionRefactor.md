# Subscription refactor handoff

Preserve commercial facts. Make each workflow easy to follow from the public command to the accepted result. The architecture is agreed. Its implementation is open. Start with a read-only design comparison, not a rewrite.

## Contents

- [Fresh session prompt](#fresh-session-prompt)
- [Starting point](#starting-point)
- [Five design decisions](#five-design-decisions)
- [Execution sequences](#execution-sequences)
- [File responsibilities](#file-responsibilities)
- [Implementation order](#implementation-order)
- [Acceptance checks](#acceptance-checks)

## Fresh session prompt

> Act as the Synza implementation engineer. Read `AGENTS.md`, `lat.md/lat.md`, `todo.md/index.md` and `todo.md/subscriptionRefactor.md`. Follow the linked contracts. Start read-only. Show Paid Start and Upgrade side by side as concrete TypeScript, including their callers, transaction boundaries, recovery and webhook acceptance. Compare the baseline and current implementation. Show what disappears across both packages. Recommend the smallest first change. Stop for explicit approval before editing. Respond tersely in Simplified Technical English.

The advisor challenges the proposal against this handoff. The executor owns investigation, implementation and validation. The user approves scope and accepts each workflow. No previous conversation is required. If an invariant conflicts with the design, show the specific case and stop.

## Starting point

Use `da8d0d54eff43c270d25fb1f2faa4f47e182110f` as the original comparison point. The implementation examined for this handoff also includes 43 staged files. Use the same working tree. Check HEAD, index, unstaged and untracked files separately. A checkout of HEAD alone omits the corrections and regression tests. If the reference is missing, ask for it. Never reset, revert or stage user work.

Previous passes made individual functions easier to read but left two directions of control. Follow the actual calls:

```text
Paid Start   Core finishStart → Core acceptStart → Stripe evidence.record
Upgrade      Stripe recordUpgrade → Core acceptUpgrade → Stripe updateAgreement
Delivery     Stripe acceptEvidence → acceptStart OR recordUpgrade
```

In Start, the reader must follow a callback to find the provider writes. In Upgrade, the integration calls Core in its own transaction. Purchase also uses a recording callback. Use Purchase for comparison only. Changing it requires separate approval.

Keep the corrections and tests. In particular, preserve retry identity, Invoice ownership across roles, Schedule clearance, explicit cutoffs and diagnostics. Compare both versions against Lat. Neither version is a template. Do not select a rebuild or discard work before the comparison.

## Five design decisions

[Boundaries](../lat.md/architecture/boundaries.md#provider-coordination) owns the coordination rules. [Domain contracts](../lat.md/domain/domain.md#responsibility-map) own commercial behavior. Use these decisions to assess the proposed code:

1. **Application.** Keep a server-owned library and typed browser SDK. Trusted Promise and Effect calls share the billing operation with HTTP. The host controls identity and permissions. Effect expresses execution, dependencies and failures. It is not another business layer.
2. **Workflow.** Core owns the commercial sequence and public result. Stripe owns financial execution and recovery. Owning a workflow does not require opening every transaction.
3. **Provider.** Core supplies authorized intent, identities and exact terms. Stripe supplies verified facts to Core acceptance. Return an operation-specific outcome, accepted changes and any required interaction. Keep Stripe SDK objects inside the integration.
4. **Acceptance.** For paid work, let Stripe call Core acceptance and record provider references in the same Jazz transaction. Use the same acceptance code for commands and deliveries. Prove direct composition can replace the Start recording callback without losing replay behavior. Do not replace it with another forwarding object.
5. **Anatomy.** Group code by business responsibility. Show the workflow first. Name files relative to their folder. Extract a function for a real decision or shared atomic work, not to shorten a caller.

Borrow the public boundary from Better Auth, the readable command sequence from PayKit, and the separation of billing responsibilities from Kill Bill. Do not copy their payment or activation rules. Use ordinary Effect functions. No generic workflow engine, universal result type or new service layer.

## Execution sequences

These diagrams show responsibility, not mandatory calls or extra transactions. Start with [Synza anatomy](../lat.md/anatomy.md#synza-execution) and the [operation cookbook](../lat.md/cookbook.md#coordinate-effects).

```text
Trusted Promise or Effect ──┐
Browser SDK → HTTP ─────────┴─→ Core operation
                                 Read position → decide → authorize actual effect
                                 ├─ Local → Jazz acceptance
                                 └─ Paid → Stripe execution or recovery ─┐
Signed delivery → verify → identify original obligation ─────────────────┤
                                                                         ↓
                                               Verify relevant provider facts
                                                                         ↓
                                               Shared paid acceptance in Jazz
```

**Command.** Preserve one visible selection: unchanged, Free, continue the original Start, new Start, paid Change or End. For Change, distinguish immediate and scheduled work. Preserve the original timing on continuation.

```text
Local Free     Activate in the selection transaction → confirm → notify if changed
New Start      Resolve route → reserve selection and binding → confirm → create payment
Continuation   Load original terms and binding → inspect original payment, never create
New Upgrade    Verify source, Schedule and payment route → reserve → confirm → update
Retry Upgrade  Retrieve original update and adjustment, never charge again
```

Recheck mutable facts after external reads. If a matching Start won during routing, inspect it. Reject a replacement source. Keep remote work outside retryable transactions. Dispatch only from the confirmed attempt. Preserve necessary checkpoints, such as proving ownership of a new Schedule before modifying it.

```text
Definitive refusal → release only the matching reservation as the operation permits
Uncertain dispatch → retain original identity → verify original work, never assume refusal
Jazz conflict      → retry local acceptance with fresh local facts, not the Stripe mutation
Lost Jazz verdict  → reconcile original work, never assume rollback
```

**Paid acceptance.** A payment response, an Invoice and an active assignment prove different things.

```text
Command response or recovered observation ──┐
Verified delivery, receipt not complete ────┴─→ Verify ownership and financial facts
                                                ↓
One Jazz transaction, supplied by the delivery processor for webhooks
  Recheck current owner, original obligation and competing acceptance
  Core: decide outcome and apply assignment, access, grants and required Activity
  Stripe: validate freshness and Invoice claims; record supporting references
  Delivery only: complete receipt with all required effects
                                                ↓
Authority confirms → report accepted changes → public result or acknowledgment
```

On replay, recognize an already accepted target without writing stale evidence. A failed check must not commit partial activation. Preserve independently verified restrictions or references even if another fact is unavailable. Do not complete an unresolved receipt. A lost verdict is not a refusal.

Follow [handler ordering](../lat.md/interfaces/webhook.md#handler-execution). Notify outside retries and only after confirmation. Do not insert handlers between dependent provider steps. A later payment interaction failure must not suppress an accepted change.

## File responsibilities

Use the [local naming rules](../.agents/traits/name-by-responsibility.md). This is a reading map for `packages/*/src/subscription/`, not a list of files to create.

| Core file | Question |
| --- | --- |
| `operations.ts` | How do `subscribe`, `cancel` and `resume` run? Start here, not in `subscribe.ts`. |
| `contracts.ts` | What can a caller supply and receive? Keep private contracts with their owners where practical. |
| `selection.ts` | Which transition, timing and permissions apply? |
| `terms.ts` | Which exact versions, cycles, amounts and mappings apply? |
| `activation.ts` | Can Free or paid Start activate? |
| `change.ts` | Can Core reserve, accept or close this replacement? |
| `agreement.ts` | How do eligibility, renewal, cancellation and resumption affect access? |

| Stripe file | Question |
| --- | --- |
| `start.ts` | How does Stripe create or recover and verify the original payment? |
| `upgrade.ts` | Did the authorized update apply? Which adjustment belongs to it? |
| `change.ts`, `end.ts` | How does Stripe schedule a change, cancel or resume? |
| `agreement.ts`, `schedule.ts` | Which agreement facts and Schedule phases are valid? |
| `requests.ts`, `discovery.ts` | How does Stripe send mutations or locate original resources? |
| `events.ts` | Which existing operation does this delivery concern? |

Keep entry, execution or recovery, verification and recording together where they form one operation. Do not add a central dispatcher or split files for symmetry.

## Implementation order

- [ ] **Design first.** Sketch the smallest correct sequence from Lat. Trace both reference versions. Classify the full diff as keep, reconsider or remove. Show actual proposed TypeScript for Paid Start and Upgrade together, with Free and delivery as checks. Include success, refusal, uncertainty and a competing delivery. Show the code that replaces each deleted responsibility. Mark uncompiled examples.
- [ ] **Get approval.** Compare reading paths, signatures, transaction counts and failure handling. Recommend a starting point. List files, tests, fixtures, exports, generated data, configuration and links that move or stay. Preserve public APIs, persisted schemas and existing scenarios. Get approval for the first bounded change.
- [ ] **Implement sequentially.** Check Select a Plan → Paid Start → Upgrade → Scheduled Change → Cancel and Resume → Delivery. Keep compliant code. Check shared delivery paths with each workflow, not only at the end. Compare against the approved TypeScript and obtain user acceptance before advancing.
- [ ] **Close the refactor.** Account for the full diff and remaining complexity. Update capability evidence and blockers. Run the separate [Phase 2 review](implementationReview.md) only when its prerequisites hold.

## Acceptance checks

Use [Subscription decisions](../lat.md/domain/subscription.md#subscription-command-decisions), [pending payments](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes), [authorization](../lat.md/architecture/authorization.md#host-boundary), [Stripe verification](../lat.md/interfaces/stripe.md#verification-by-operation), [atomic acceptance](../lat.md/architecture/storage.md#acceptance-composition) and [receipt processing](../lat.md/architecture/webhookProcessing.md#receipt-and-effect-acceptance). Test the differences that change the outcome:

- Local Free activation must not contact Stripe. A paid move to Free uses [End](../lat.md/domain/subscription.md#cancel-and-move-to-free). Rejected reservation attempts must not dispatch, grant or notify. Preserve the original native Customer and selected version across retries.
- Separate Upgrade application, attributable payment and eligibility. A paid renewal is not a paid adjustment. Expiry does not prove renewal. Preserve the verified reset anchor, current source, restrictions and independent cancellation where applicable.
- Test stale responses, lost verdicts, duplicate receipts and command versus delivery races. Check preserved consumption, grants, Activity, Invoice attribution and forbidden effects, not only return values.
- Show before and after across both packages and adjacent callers. List eliminated decisions, representations, callbacks and reads. Justify retained checks by the failure they prevent. Reject hidden second dispatches, mutable authorized requests and relocated complexity. Lines, function counts and comparisons are indicators, not quotas.
- Measure the same paths before and after. Count Jazz reads, writes and transactions separately from Stripe transport requests. Compare by scenario. Distinguish logical calls from network round trips. Stop for approval if additional work is necessary.
- Run the [project checks](../AGENTS.md#testing). Obtain independent architecture, financial correctness and test assertion reviews. Resolve findings and rerun affected checks. Report local, compiler, browser and live evidence separately. No live provider work without approval.

The prior local run passed 696 tests. Across 305 Subscription tests it measured 17,918 Jazz reads, 9,022 writes, 7,282 transactions and 3,468 Stripe transport requests with a double. The comparison counted each `billingTransaction` attempt, its `one` and `all` reads, other transaction methods as writes, and requests at the Stripe test transport. It did not count all database traffic. Reproduce the comparison on matched tests. These counts do not prove live behavior. Passing tests alone does not establish readability or architectural compliance.
