# Reconcile a subscription

Reconciliation updates an existing Subscription from verified lifecycle and coverage facts. [[subscriptions|Subscriptions]] owns valid outcomes; [[allowances|Allowances]] owns their accounting effects.

## Table of contents

Follow existing-assignment verification before accepting lifecycle changes or renewing allowances.

- [Goal and triggers](#goal-and-triggers)
- [Prerequisites](#prerequisites)
- [Main sequence](#main-sequence)
- [Renewal and payment failure](#renewal-and-payment-failure)
- [External cancellation, reversal, and termination](#external-cancellation-reversal-and-termination)
- [Late confirmation of existing coverage](#late-confirmation-of-existing-coverage)
- [Partial and unknown outcomes](#partial-and-unknown-outcomes)
- [Resolve blocked work](#resolve-blocked-work)
- [Scope and evidence limits](#scope-and-evidence-limits)

## Goal and triggers

Synza reconciles an existing assignment through its integration and internal processing. A Customer need not request another Plan selection.

- **Goal:** accept supported lifecycle facts, establish covered periods, and apply due allowance work without rewriting accepted history.
- **Triggers:** selected verified provider notifications, reconciliation when invoked, or continuation of retained unfinished work.
- **Completion:** accept the supported change and related accounting, recognize an already accepted result, or preserve an explicit unresolved or blocked outcome.

For Stripe, [[stripeNotifications#Notifications and reconciliation|notification ingress]] and [[stripeExecution#Processing and recovery decisions|internal recovery]] own delivery and execution. This journey adds no host-facing recovery method or mandatory application callback.

## Prerequisites

Resolve the existing Customer, assignment, exact version, and relevant operation or period before applying evidence.

- Use [[stripe#Operation identity and correlation|operation correlation]], not only the provider Subscription ID. One remote subscription can span multiple local assignments.
- Verify the evidence under [[provider#Verification and uncertain outcomes|Provider]]. A status, payment marker, or notification name alone does not establish coverage.
- Apply [[authorization#Host boundary|host authorization]] to host-requested actions. Provider delivery uses its own signature and destination checks, not a Customer callback.
- Respect [[customers#Removal|Customer removal]]: late notifications follow [[stripeExecution#Customer removal coordination|receipt-only completion]], not cleanup or reactivation.

## Main sequence

Synza separates received evidence, business acceptance, and optional host notification.

1. Resolve the original assignment, operation, and covered period. Recognize effects that were already accepted.
2. Verify the required terms, accepted provider payment outcome where required, and supported lifecycle facts. Obtain related resources when evidence is insufficient.
3. Evaluate coverage and external-change rules for that assignment. Do not import an unsupported Plan replacement or external future phase.
4. Apply due [[allowances#Renewal boundaries|allowance accounting]] only for established eligible periods, preserving accepted reports and consumption effects.
5. Obtain [[storage#Jazz transaction acceptance|Jazz acceptance]] of related local changes. For queued Stripe work, accept effects and processing completion together under [[stripeExecution#Processing and recovery decisions|the processing contract]].
6. After acceptance, attempt optional [[appEvents|app callbacks]] only when their lifecycle trigger applies. A financial refresh or lazy renewal alone does not emit a lifecycle event.

Durable webhook acknowledgment confirms receipt, not this sequence's completion. Callback failure does not undo billing acceptance or reopen processed work.

## Renewal and payment failure

Verify coverage for the existing assignment, then renew allowances on their own schedule. Billing recurrence and allowance reset intervals can differ.

For verified continuing coverage: establish the applicable terms and period → retain assignment identity and version → process due eligible allowance boundaries. Ordinary renewal does not create another assignment or reset its original allowance anchor.

For a payment-failure notification: verify the intended obligation and failure facts → refresh the selected financial observations → evaluate access from verified coverage. Failure does not shorten an already verified period or establish immediate termination by itself.

When no further coverage is verified, apply [[subscriptions#Scheduled activation without grace|no-grace access]] at the verified end. Stop access and new allocation earning from that assignment without declaring an uncertain payment failed, deleting records, or automatically assigning Free.

Payment continuation for a pending selection remains in [[selectPlan|Select a plan]] and [[stripe#Financial records and host interaction|Stripe host interaction]]. This journey adds no dunning or automatic payment retry. A card update alone proves neither settlement nor an invoice retry.

## External cancellation, reversal, and termination

Accept supported external lifecycle changes only after verification under [[subscriptions#External changes|the external-change rules]].

- **Period-end cancellation:** verify the resulting cancellation and coverage end → accept the future coverage change → retain the assignment and coverage through its verified end.
- **Cancellation reversal:** verify reversal → check for conflicting scheduled work → accept only an unconflicted reversal. Retain the assignment, version, allowances, and clocks.
- **Immediate termination:** verify the termination instant → end coverage and new allowance earning at that instant → preserve accepted report decisions, consumption effects, and unrelated Entitlements.

After verified paid termination, apply [[customers#Free defaults|Free-default initialization]] for the terminated captured Group. Accept any fallback after related target retirement and provider observation updates, in the same transaction as termination and receipt completion.

Synchronize provider status and dates without promising consistency after direct external Plan edits. Do not import external Plan replacements, externally authored phases, or new external subscriptions. Synza-initiated scheduled activation continues in [[selectPlan#Scheduled activation|Select a plan]].

## Late confirmation of existing coverage

Late evidence can restore current service for an accepted assignment. It does not reconstruct historical access or missed allowances.

1. Verify current applied terms and qualifying service covering acceptance under [[subscriptions#Late confirmation of existing coverage|current-service eligibility]].
2. Check assignment ownership and accepted termination or replacement cutoffs.
3. Reconcile accounting under existing coverage. Apply [[subscriptions#Prospective coverage restoration|restoration rules]] if accepted coverage has expired.
4. Make only current-period remaining units available, once. Preserve the original anchor, current-period consumption, and accepted report outcomes and effects.

[[subscriptions#Prospective coverage restoration|Restoration]] requires no proof of continuity across the preceding gap.

Valid historical evidence that does not cover acceptance can complete financial observation without changing access. For a newly activating scheduled target, use [[selectPlan#Scheduled activation|prospective activation]]. Already blocked receipts are not reset by either rule.

## Partial and unknown outcomes

Missing evidence, confirmed failure, and uncertain execution remain distinct. A retry must not duplicate accepted effects or restore a superseded assignment.

- Duplicate or reordered deliveries resolve to their original work. Recognize accepted changes without granting again.
- If evidence is incomplete, retain the unknown result and verified access limits. Current-resource reads cannot reconstruct omitted historical facts.
- If Jazz acceptance is uncertain, establish whether it succeeded before advancing. Confirmed local conflict requires reevaluation, not repeated completed provider effects.
- Continue unfinished operations under their original identity and [[stripe#Remote execution and local acceptance|retry rules]]. Lease expiry or retry exhaustion does not prove remote failure.
- Preserve blocked work and recovery evidence under [[stripeExecution#Processing and recovery decisions|internal recovery]]. Operator intervention can be needed; completion is not guaranteed.

Incoming-work recovery does not guarantee outgoing callback delivery. Never repeat billing effects to repair a lost callback.

## Resolve blocked work

An operator follows [[stripeExecution#Operator reconciliation|the operator workflow]] when normal processing cannot establish a safe result.

Inspect retained identity and pending inputs → check immutable subscription request admission and worker ownership → obtain exact scoped provider evidence → classify the result → use an available fenced acceptance path, or retain the block. Customer and Catalog actions retain their separate sender rules.

## Scope and evidence limits

This journey groups the existing Subscription lifecycle, not one file per notification or a new synchronization service.

Purchase execution, pending purchase continuation, and scheduled target activation remain in [[selectPlan|Select a plan]]. The contracts specify intended outcomes; provider evidence mappings and processing mechanisms still need implementation and verification.
