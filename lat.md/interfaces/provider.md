# Provider

Dedicated integrations verify provider facts. Subscriptions decides acceptance and access; Allowances calculates their accounting consequences.

## Table of contents

Read verification obligations before defining each integration's resource mappings and results.

- [Verification and uncertain outcomes](#verification-and-uncertain-outcomes)
- [Cross-currency verification](#cross-currency-verification)
- [Customer synchronization](#customer-synchronization)
- [Customer removal capability](#customer-removal-capability)
- [Dedicated integrations](#dedicated-integrations)
- [Remaining integration work](#remaining-integration-work)

## Verification and uncertain outcomes

An integration supplies evidence for the intended change. It does not select local activation timing or allowance behavior.

Verify the target terms and any required payment for the intended Customer and change. Returning a Subscription object, creating checkout, or reporting an active status alone does not establish both facts. Free requires no payment when none is required.

Use the [[subscriptions#Qualifying settlement|accepted provider payment outcome]] for the exact intended invoice. Correlate scope, Customer, operation, Subscription, item, target Price, quantity, currency, service period, and applied target terms. Do not independently audit funding, tax, or proration arithmetic.

Distinguish verified provider facts, confirmed provider-operation failure, and an unknown outcome. A timeout or missing notification does not prove nonpayment. Evaluate provider event times and billing-period dates under the linked activation rules.

Subscriptions owns [[subscriptions#Accepted access|business acceptance]], [[subscriptions#Scheduled activation|scheduled activation]], and [[subscriptions#Scheduled activation without grace|access when confirmation is missing]]. A provider request is not required before every denial caused by a known verified-period end. Later reconciliation can establish additional facts.

Each integration keeps its provider-specific facts and lifecycle. [[billingApi#Billing interaction results|Billing API]] defines the common result values; these are not provider SDK responses or implementation evidence.

## Cross-currency verification

Supply evidence for the [[subscriptions#Cross-currency replacement|currency policy]] under the verification rules above.

- Correlate provider evidence with the operation and resources required by the linked policy, including delayed deliveries.
- Verify the new subscription's captured terms and payment before requesting source period-end cancellation.
- Confirm the resulting source cancellation schedule before local replacement, not merely request submission. Do not wait for actual source termination.
- Establish provider evidence for terminal unpaid closure and current target eligibility when confirmation is delayed.

[[stripe#Subscription operations|Stripe operations]] owns its cancellation fields and protocol evidence. [[stripeExecution|Stripe execution]] and [[stripeSchema#Stripe tables|Stripe schema]] own its coordination and persisted correlation.

## Customer synchronization

The bound integration creates or updates its provider Customer from accepted local Customer details when synchronization is requested or provider work needs the association.

Reuse an existing association when present. Otherwise, create and retain the provider association under the integration's mapping rules. This does not create a new Synza Customer or establish [[subscriptions#Accepted access|subscription acceptance or payment]].

Verify the scoped original creation request and Customer correlation, or an independently verified original result. Accept one exclusive association separately from profile synchronization. Changed profile values do not invalidate that binding. Removal recovery binds only the association.

The native association owns the verified provider identity. Unknown work retains required sender and correlation evidence, not a duplicate creation result or generic outcome. Verified successful-response completion follows the integration's atomic acceptance rules.

[[setupCustomer#Execution flow|Customer setup]] owns the local-then-remote sequence for explicit synchronization and its [[setupCustomer#Failure boundaries|failure boundaries]].

If provider creation or association acceptance is uncertain, do not blindly create another provider Customer on retry. Reconcile the intended association using provider facts. The exact idempotency and recovery mechanism remains integration-specific.

Explicit synchronization always sends the current accepted full profile, even when unchanged. UPDATE is best-effort. Errors remain visible without undoing local acceptance. No durable UPDATE sender lock, global ordering, permanent equality, or resynchronization loop is promised.

The host remains the profile authority. No field-selection configuration or synchronized-profile cache is used. Normal automatic HTTP setup does not push the profile; [[setupCustomer#Execution flow|Customer setup]] owns explicit synchronization.

## Customer removal capability

`CustomerProvider.prepareRemoval` verifies provider cleanup and returns a database-only callback for final local acceptance.

The callback retains scoped deletion or explicit absence evidence in memory. Core runs it with core deletion in one final transaction. [[storage#Customer removal acceptance|Storage]] owns the required identity and ownership checks.

[[stripeExecution#Customer removal coordination|Removal coordination]] owns Stripe recovery and notification behavior. The capability does not promise autonomous removal.

## Dedicated integrations

Each integration owns its provider resource mappings, SDK operations, evidence fields, delivery handling, and operation results.

[[stripe|Stripe]] records that integration's requirements, official provider behavior, open questions, and acceptance examples. Its presence does not establish implemented support. Add other integration contracts when they are investigated.

Keep provider SDK fields out of domain policy. Link [[catalog|Catalog]], [[subscriptions|Subscriptions]], [[customers|Customers]], and [[allowances|Allowances]] instead of copying their rules.

## Remaining integration work

[[stripe#Implementation research|Stripe research]] owns remaining evidence mappings and correlation. [[billingApi#Interface completion|Billing API]] owns public types; [[setup#Interface completion|Setup and lifecycle]] owns configuration completion. Preserve the agreed decisions and result values.
