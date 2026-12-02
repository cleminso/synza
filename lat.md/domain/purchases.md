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

These actions belong to subscription selection, not a separate public recovery surface. The [Subscription ledger](../../todo.md/subscriptions.md) tracks implementation.

| Action | Business result | Owning contract |
| --- | --- | --- |
| Admit an attempt | Bind request identity and captured intent before provider work. | [[purchases#Identity and captured intent]], [[storage#Purchase admission]] |
| Continue an attempt | Reuse the original source, target, and any frozen provider request. | [[purchases#Reentry and replay]] |
| Replay an outcome | Return retained results without repeating accepted effects. | [[purchases#Reentry and replay]] |
| Close without activation | Release unresolved work only after verified terminal closure. This does not assert that money was never paid. | [[purchases#Retention and closure]], [[subscriptions#Cross-currency replacement]] |
| Retain replay evidence | Preserve identity and outcome while the same Customer exists. | [[purchases#Retention and closure]] |

## Identity and captured intent

Scope a purchase identity to one Customer within one logical billing store, across all Groups. Different Customers can use the same identity.

- A purchase identity is neither authorization nor a provider request key.
- Before provider work, bind the identity and captured intent under [[storage#Purchase admission|Jazz purchase admission]]. Identical requests resolve one operation, not independent Checkouts.
- Match the requested logical Plan ID exactly. A different logical Plan conflicts before new billing effects. Return destinations follow [[billingApi#Return destinations|invocation authorization and frozen-request rules]], not lifetime intent comparison.
- At admission, retain the requested logical Plan ID, source assignment, and exact target version. The exact version owns terms and currency. Do not retain a separate purchase-input JSON object, frontend base, or return URLs.
- Before provider mutations, accept [[stripeExecution#Subscription change coordination|source preparation]]. Admission does not fix a billing period.

[[billingApi#Purchase request identity and reentry|Billing API]] defines the optional `requestKey`, caller obligations, and generated-key behavior. [[subscriptions#Purchase occupancy|Subscriptions]] owns occupancy and conflicts independently of request identity.

## Reentry and replay

Resolve the retained operation before choosing a source or target from current state. Reentry continues the original attempt, not today's interpretation of its intent.

- Resolve the retained key and requested logical Plan ID before choosing a source or target. Terminal replay uses retained identity and outcome without a new Catalog read.
- Validate the request and authorize every call. Resolve and authorize invocation destinations before effects under [[billingApi#Return destinations|Return destinations]].
- Reuse the source, exact target, action-specific source preparation, and any existing frozen provider request. Resume uses current clearance without requiring old-period equality. Changed invocation URLs neither conflict with purchase identity nor replace an existing Checkout Session.
- Preserve completed prerequisite progress after its wire inputs retire. Reentry verifies current state or conflicts. An old operation does not authorize clearing a later external cancellation, configuration change, or schedule.
- The first durable Checkout request owns its absolute return URLs. Reauthorize those URLs before resending that request or returning its Checkout continuation.
- Terminal replay and payment processing require no navigation-policy gate. An unprepared Checkout needs authorized caller context before its first request is created; no autonomous first-creation path is added.
- Return the operation's verified outcome or usable payment continuation. Unknown execution requires reconciliation; it is not permission to create another Checkout.
- Replay a terminal outcome without repeating provider work or allocations.
- A new identity names a separate attempt, still subject to occupancy and conflict rules. It cannot bypass unresolved work.

[[selectPlan|Select a plan]] owns the request journey. [[reconcileSubscription|Reconcile a subscription]] covers independent lifecycle observations; it does not reinterpret captured purchase intent.

## Retention and closure

Retain the stable key, requested logical Plan ID, exact target, source correlation, and terminal outcome without automatic expiry while the same Customer exists.

After [[subscriptions#Cross-currency replacement|verified closure]] releases an attempt, another eligible attempt uses a new identity. Abandonment, timeouts, or a lost response do not establish closure.

Record terminal closure as `closedWithoutActivation` with its verified reason. This means the target did not activate, not that money was never paid. [[stripe#Subscription operations|Stripe closure rules]] distinguish pre-boundary abandoned scheduling from original-invoice upgrade closure. Refunds remain host-managed.

[[customers#Removal|Completed Customer removal]] deletes Customer-owned purchase replay evidence. A later Customer with the same public ID does not inherit it. Provider-step retention and shared webhook evidence follow their separate [[stripeExecution#Completion and recovery|execution contracts]].

**Open review:** retain replay evidence for the Customer's lifetime? The current no-automatic-expiry rule remains unchanged. [Subscription verification work](../../todo.md/subscriptions.md#verification) owns the review.

## Related contracts

Keep public shape, persistence, provider execution, and business identity distinct.

[[billingApi#Purchase request identity and reentry|Billing API]] owns request fields. [[stripeSchema#Stripe tables#Subscription linkage|Stripe schema]] owns lookup and retained identity. [[stripeExecution#Processing and recovery decisions|Stripe execution]] resumes work when invoked; no host-facing recovery method is added.
