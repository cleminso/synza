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
| Continue an attempt | Reuse the original source, target, destinations, and provider parameters. | [[purchases#Reentry and replay]] |
| Replay an outcome | Return retained results without repeating accepted effects. | [[purchases#Reentry and replay]] |
| Close an unpaid attempt | Release unresolved work only after verified terminal closure. | [[purchases#Retention and closure]], [[subscriptions#Cross-currency replacement]] |
| Retain replay evidence | Preserve identity and outcome while the same Customer exists. | [[purchases#Retention and closure]] |

## Identity and captured intent

Scope a purchase identity to one Customer within one logical billing store, across all Groups. Different Customers can use the same identity.

- A purchase identity is neither authorization nor a provider request key.
- Before provider work, bind the identity and captured intent under [[storage#Purchase admission|Jazz purchase admission]]. Identical requests resolve one operation, not independent Checkouts.
- Match the requested logical Plan ID exactly. Compare return destinations under [[billingApi#Return destinations|the captured absolute-destination rules]]. Changed intent conflicts before new billing effects.
- At admission, capture the source assignment, exact target version and terms, currency, approved frontend base when supplied, and resolved destinations.
- Before provider mutations, accept [[stripeExecution#Subscription change coordination|source preparation]]. Admission does not fix a billing period.

[[billingApi#Purchase request identity and reentry|Billing API]] defines the optional `requestKey`, caller obligations, and generated-key behavior. [[subscriptions#Purchase occupancy|Subscriptions]] owns occupancy and conflicts independently of request identity.

## Reentry and replay

Resolve the retained operation before choosing a source or target from current state. Reentry continues the original attempt, not today's interpretation of its intent.

- Load the retained operation before resolving relative return paths. Reuse its captured frontend base, source, target version and terms, currency, URLs, and saved source preparation.
- Validate the request and authorize every call. Revalidate captured destinations under current host policy; changed authorization does not permit substituting different intent.
- Return the operation's verified outcome or usable payment continuation. Unknown execution requires reconciliation; it is not permission to create another Checkout.
- Replay a terminal outcome without repeating provider work or allocations.
- A new identity names a separate attempt, still subject to occupancy and conflict rules. It cannot bypass unresolved work.

[[selectPlan|Select a plan]] owns the request journey. [[reconcileSubscription|Reconcile a subscription]] covers independent lifecycle observations; it does not reinterpret captured purchase intent.

## Retention and closure

Retain the identity, captured intent, and terminal outcome without automatic expiry while the same Customer exists.

After [[subscriptions#Cross-currency replacement|verified closure]] releases an attempt, another eligible attempt uses a new identity. Abandonment, timeouts, or a lost response do not establish closure.

[[customers#Removal|Completed Customer removal]] deletes Customer-owned purchase replay evidence. A later Customer with the same public ID does not inherit it. Provider-step retention and shared webhook evidence follow their separate [[stripeExecution#Completion and recovery|execution contracts]].

## Related contracts

Keep public shape, persistence, provider execution, and business identity distinct.

[[billingApi#Purchase request identity and reentry|Billing API]] owns request fields. [[stripeSchema#Stripe tables#Subscription linkage|Stripe schema]] owns lookup and captured-intent representation. [[stripeExecution#Processing and recovery decisions|Stripe execution]] resumes work when invoked; no host-facing recovery method is added.
