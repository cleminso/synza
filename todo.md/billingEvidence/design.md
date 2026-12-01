# Billing evidence redesign

Review retained requests, invoice attribution, webhook input, and Customer removal together. These are proposals, not agreed contracts or an implementation plan.

## Contents

- [Scope and baseline](#scope-and-baseline)
- [Evidence labels](#evidence-labels)
- [Joint review candidates](#joint-review-candidates)
- [Decision boundary](#decision-boundary)

## Scope and baseline

[Stripe execution](../../todo.md/stripeExecution.md#remote-mutation-recovery) owns the deferred review, implementation evidence, and validation limits.

## Evidence labels

Keep implementation dependencies separate from customer guarantees and representation choices.

- **Current dependency** = required by today's implementation.
- **Justified guarantee** = supported by customer need + concrete failure.
- **Minimum representation** = sufficient without unnecessary duplication.

Current consumers establish dependencies, not minimum necessity. A candidate has value only if it removes duplication, retention coupling, or reconstruction. Moving the same facts into different JSON is not a reduction.

## Joint review candidates

Each row names an assumption and the evidence needed to accept or reject it.

| Candidate and current dependency | Assumption to test | Evidence needed / rejection criterion |
| --- | --- | --- |
| Payment verification policy. [Upgrade verification](../../packages/stripe/src/subscription/upgradeEvidence.provider.ts) checks credit provenance and totals; it does not recalculate Stripe's proration formula. | Some checks might rely on Stripe without exposing Customers to unpaid service. | Compare customer need and concrete wrong-payment/access failures under the [payment contract](../../lat.md/interfaces/stripe.md#payment-coverage-evidence). Reject reduced checks if they admit unpaid or misattributed service without an approved policy change. |
| Original period and correlation. Current consumers read all five `upgradeContext` fields for admitted-period preservation, provenance, and reconciliation in [upgrade execution](../../packages/stripe/src/subscription/upgradePurchase.service.ts) and [reconciliation](../../packages/stripe/src/subscription/reconciliation.service.ts). | A smaller subset or stable derivation might suffice; neither is proved. | Identify facts required by the selected customer promise. Test smaller retained or derived representations across renewal, reordered events, and source termination. Remove facts that no justified guarantee needs. Reject loss of required evidence. |
| Temporary transport, completed prerequisites, and lasting evidence share [request steps](../../packages/stripe/src/jazz/stripe.payloads.ts). [Recovery](../../lat.md/architecture/stripeExecution.md#completion-and-recovery) and [purchase replay](../../lat.md/architecture/stripeSchema.md#subscription-linkage) have different retention needs. | Completed prerequisite facts might survive without their full transport envelope. | Trace consumers through pruning, delayed completion, and replay. Assess net reduction in duplication, retention coupling, and reconstruction; stable canonical lookup can supply derived facts. Reject loss of required identity or sender-stop proof, mere relocation, or a new equivalent history framework. |
| Typed cleanup progress and scope. [Removal](../../packages/stripe/src/customer/removeStripeCustomer.command.ts) uses inventory, destination facts, request results, and stopped-sender evidence. | Explicit progress might replace request interpretation without weakening cleanup gates. | Compare interrupted cleanup, late resources, competing senders, and destination mismatch. Reject any shape that cannot prove cleanup scope or only relocates the existing envelope. |
| Webhook input and history retention. [Processing input](../../lat.md/architecture/stripeSchema.md#webhook-event) supplies signed historical correlation; [invoice evidence](../../packages/stripe/src/subscription/invoiceEvidence.storage.ts) supplies accepted attribution. | Some completed-event facts might be derived or pruned without coupling invoice retention to receipts. | Trace restart, reordered settlement, ownerless terminal evidence, and duplicate receipt checks. Reject reliance on current provider state to reconstruct lost history or pruning that removes needed attribution. |
| Recovery behavior, separate from representation. [Processing recovery](../../lat.md/architecture/stripeExecution.md#processing-and-recovery-decisions) retains safe retries and blocked evidence. | A narrower recovery policy might remove measured complexity. | Measure removed mechanisms against concrete reliability loss. Keep safe retries unless enough complexity benefit justifies the reliability cost and changed guarantees receive explicit approval. |

## Decision boundary

For each candidate, establish the **Justified guarantee** before selecting a **Minimum representation**. Resolve shared ownership and retention effects through joint analysis, not an isolated retained-request redesign.

Current contracts remain authoritative. Changes to customer promises or recovery guarantees require explicit approval.
