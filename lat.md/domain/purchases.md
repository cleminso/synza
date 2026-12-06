# Purchases

A purchase request identifies one captured selection attempt for a Customer. These rules define intent, reentry, and retained outcomes, not a new billing entity or public recovery method.

## Table of contents

Read identity and capture before replay and closure.

- [Actions](#actions)
- [Identity and captured intent](#identity-and-captured-intent)
- [Reentry and replay](#reentry-and-replay)
- [Retention and closure](#retention-and-closure)
- [Related contracts](#related-contracts)

## Actions

These actions belong to subscription selection, not a separate public recovery surface.

| Action | Business result | Owning contract |
| --- | --- | --- |
| Admit an attempt | Bind request identity and captured intent before provider work. | [[purchases#Identity and captured intent]], [[storage#Purchase admission]] |
| Continue an attempt | Reuse the original source, target, and any frozen provider request. | [[purchases#Reentry and replay]] |
| Replay an outcome | Return retained results without repeating accepted effects. | [[purchases#Reentry and replay]] |
| Close without activation | Release unresolved work only after verified terminal closure. This does not assert that money was never paid. | [[purchases#Retention and closure]], [[stripeExecution#Operator reconciliation]] |
| Retain replay evidence | Preserve identity and outcome while the same Customer exists. | [[purchases#Retention and closure]] |

## Identity and captured intent

Scope a purchase identity to one Customer within one logical billing store, across all Groups. Different Customers can use the same identity.

- A purchase identity is neither authorization nor a provider request key.
- Before provider work, bind the identity and captured intent under [[storage#Purchase admission|Jazz purchase admission]]. Identical requests resolve one operation, not independent Checkouts.
- Match the requested logical Plan ID exactly. A different logical Plan conflicts before new billing effects. Return destinations follow [[billingApi#Return destinations|invocation authorization and frozen-request rules]], not lifetime intent comparison.
- At admission, retain the source assignment and exact target version. Derive the requested logical Plan ID from that retained version. The version owns terms and currency. Do not copy the logical Plan ID, transition, frontend base, or return URLs.
- The purchase owns nullable `scheduledFor`. Confirmed scheduling sets the source's `acceptedFuturePurchaseId` to that purchase. A pending replacement has its own identity and does not replace this pointer before confirmation. Keep `resultAssignmentId` null until activation.
- For a new same-currency paid replacement, capture `replacementTiming` with admission: `immediate` for a higher normalized target amount; `periodEnd` for a lower or equal amount, regardless of billing interval. Leave it null for other selections, including cross-currency replacements. This is captured internal intent, not a public timing input.
- Reentry preserves captured timing. An existing `periodEnd` target remains scheduled even if a new request would qualify for immediate upgrade. Do not reinterpret an old null marker as an immediate upgrade without original execution evidence. Missing evidence can require [[stripeExecution#Operator reconciliation|operator reconciliation]].
- Before provider mutations, accept [[stripeExecution#Subscription change coordination|source preparation]]. Admission does not fix a billing period.

[[billingApi#Purchase request identity and reentry|Billing API]] defines the optional `requestKey`, caller obligations, and generated-key behavior. [[subscriptions#Purchase occupancy|Subscriptions]] owns occupancy and conflicts independently of request identity.

## Reentry and replay

Resolve the retained operation before choosing a source or target from current state. Reentry continues the original attempt, not today's interpretation of its intent.

- Resolve the retained key and exact version before choosing a source or target. Compare the logical Plan ID derived from that version. Terminal replay permits a retained-version lookup, not current Catalog selection.
- Validate the request and authorize every call. Resolve and authorize invocation destinations before effects under [[billingApi#Return destinations|Return destinations]].
- Reuse the source, exact target, and action-specific source preparation. Initial creation is limited to the confirmed admitting invocation; retained calls recover its resource. Mutable changes reuse their frozen request. Changed URLs never replace an existing Session.
- Preserve completed prerequisite progress after its wire inputs retire. Reentry verifies current state or conflicts. An old operation does not authorize clearing a later external cancellation, configuration change, or schedule.
- Every mutable subscription action uses immutable request admission with its original key, body, and retry cutoff. Concurrent continuations share that request. Original execution proof, current provider verification, and local source/intent/observation freshness are separate checks.
- The original Checkout Session owns its return URLs. Reauthorize them before returning its continuation. SDK retries preserve the admitting invocation's parameters.
- Terminal replay and payment processing require no navigation-policy gate. First creation needs the confirmed admitting invocation and authorized caller context. No autonomous first-creation or retained-call resend path is added.
- Return the operation's verified outcome or usable payment continuation. Reconcile unknown execution through original provider resources. Accepted admission with unavailable execution evidence preserves unresolved occupancy.
- Replay a terminal outcome from retained identity, outcome, and the target version's logical Plan identity. Do not validate the old source or repeat provider work or allocations.
- A new identity names a separate attempt, still subject to occupancy and conflict rules. It cannot bypass unresolved work.
- One-call future-intent conversion or upgrade keeps one purchase identity through cleanup and the dependent change. An independently requested resume uses its own identity. Reusing a cleared target's old key replays its original result; it does not schedule that target again.

[[selectPlan|Select a plan]] owns the request journey. [[reconcileSubscription|Reconcile a subscription]] covers independent lifecycle observations; it does not reinterpret captured purchase intent.

## Retention and closure

Retain the stable key, exact target, source correlation, and terminal outcome without automatic expiry while the same Customer exists. The retained version supplies logical Plan identity.

After verified terminal closure releases an attempt, another eligible attempt uses a new identity. Abandonment, timeouts, or a lost response do not establish closure.

Record terminal closure as `closedWithoutActivation` with its reason and [[stripe#Subscription operations|verified provider evidence]]. Retain unfinished requests as required by the closure reason. A terminal outcome alone permits neither request deletion nor new provider effects. The host manages refunds.

[[customers#Removal|Customer removal]] deletes owned purchase records in final local acceptance, without an intermediate closure outcome. Late notifications follow [[stripeExecution#Customer removal coordination|removal coordination]] and must not activate access. Removal does not prove that Stripe never activated the target or charged money.

[[stripeExecution#Operator reconciliation|Operator reconciliation]] can establish completion, verified closure, or continued uncertainty from retained evidence. It must not change captured intent, reopen an accepted result, or release occupancy merely to unblock a new purchase.

[[customers#Removal|Completed Customer removal]] deletes Customer-owned purchase replay evidence. A later Customer with the same public ID does not inherit it. Provider-step retention and shared webhook evidence follow their separate [[stripeExecution#Completion and recovery|execution contracts]].

## Related contracts

Keep public shape, persistence, provider execution, and business identity distinct.

[[billingApi#Purchase request identity and reentry|Billing API]] owns request fields. [[schema#Core tables|Core schema]] owns purchase persistence and replay identity. [[stripeSchema#Stripe tables#Subscription linkage|Stripe schema]] owns the provider extension. No host-facing recovery method is added.
