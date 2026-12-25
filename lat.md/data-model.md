# Synza data model

This reference connects billing concepts, current records, and owning contracts.

## Contents

Read the relationships, then follow the rule owners for constraints and transitions.

- [Commercial values](#commercial-values)
- [Fact lifetimes](#fact-lifetimes)
- [Record structure](#record-structure)
- [Core relationships](#core-relationships)
- [Selections and lifecycle](#selections-and-lifecycle)
- [Provider records](#provider-records)
- [Activity records](#activity-records)
- [Representation boundary](#representation-boundary)

## Commercial values

Start from the commercial contract. The rows describe business concepts, not required types, tables or joins. Apply [[boundaries#Commercial representations]] before adding a representation.

| Established value and owner | How consumers use it |
| --- | --- |
| [[customer#Customer identity]] | Commands bind the native owner. Deliveries check that same owner, not the current holder of a public ID. |
| Recurring price: [[catalog#Actions]] | Subscription compares amounts and cycles. Stripe uses the payment reference and verifies the selected terms. |
| [[subscription#Assignment, commitment and decision]] | Customer reports assignments and confirmed changes. Entitlement evaluates access. Recovery follows the original commitment. |
| Captured terms: [[purchase#Buy a Plan]] | Direct payment verification checks the commercial total. Checkout verifies the selected item and quantity, not equality with the Catalog total. Grants use the captured version and quantity. |
| [[domain#Payment responsibilities]] | Core accepts verified outcomes. The application returns required interactions. |
| [[entitlement#Check Feature access]] | Check, Report and Customer summaries use accepted allocations, not the current Catalog. |
| [[stripe#Provider boundary]] | Execution and delivery use the binding to locate the original financial operation. |
| [[invoice#Synchronize invoice observations]] | Customer-scoped lists display finalized summaries without deciding access. |
| Activity: [[activity#Scope]] | Operators inspect retained occurrences without replaying billing decisions. |

## Fact lifetimes

Ask what established the fact and what could invalidate its use. The same row can retain an identity across several transitions without proving that an earlier decision still applies.

| Fact | Established by | Limit on reuse |
| --- | --- | --- |
| Selected recurring terms | Catalog resolves an exact version, billing choice and payment reference. | New admission and recovery can use different lookups. Recovery follows the retained version and choice, not the latest offer. |
| Commercial commitment | Core reserves the selection. Jazz confirms the reservation and its execution binding together for paid work. | The identity survives interruption. It does not prove that the provider received the request. |
| Provider application | The integration correlates the observed change with the original execution. | Treat application as payment evidence only where [[stripe#Verification by operation]] permits it. Core still decides activation. |
| Assigned Plan | Core accepts activation. | The assignment can remain current while access is restricted. An ended assignment can still identify historical work. |
| Purchase total | Purchase combines the captured quantity with the exact version's unit amount. | Continuation uses the original terms. A later offer cannot change the total. |
| Effective balance | Entitlement evaluates accepted allocations, access and resets for the accounting instant. | A read describes that instant. Report evaluates again in the transaction that deducts usage. |

For example, a scheduled target can apply at the provider before Core can activate it. The source remains assigned. A confirmed End can then coexist with the applied target. A single choice between “End” and “Change” would lose one fact. See [[subscription#Scheduled activation]].

## Record structure

The diagram describes [[packages/synza/src/jazz/billing.schema.ts#billingTables|current billing declarations]] and [[packages/stripe/src/jazz/stripe.schema.ts#stripeTables|Stripe declarations]]. It does not prescribe how to represent agreements or prove contract compliance.

Core and Stripe each ship one initial Jazz snapshot. Stripe includes the Core tables. These baselines do not migrate obsolete pre-release stores. See [[runtime#Upgrade preservation]] for supported stores.

```mermaid
erDiagram
    synza_activity_log
    synza_stripe_purchase
    synza_stripe_webhook_event

    synza_customer ||..o{ synza_subscription : customer
    synza_plan_version ||..o{ synza_subscription : planVersion
    synza_subscription |o..o{ synza_subscription : sourceAssignment
    synza_plan_version ||..o{ synza_plan_feature : planVersion
    synza_feature ||..o{ synza_plan_feature : feature
    synza_customer ||..o{ synza_entitlement : customer
    synza_subscription |o..o{ synza_entitlement : subscription
    synza_purchase |o..o{ synza_entitlement : purchase
    synza_feature ||..o{ synza_entitlement : feature
    synza_customer ||..o{ synza_stripe_customer : customer
    synza_stripe_customer ||..o{ synza_stripe_subscription : stripeCustomerMapping
    synza_subscription |o..o{ synza_stripe_subscription : currentAssignment
    synza_subscription |o..o{ synza_stripe_subscription : scheduledSubscription
    synza_subscription |o..o{ synza_stripe_subscription : pendingSubscription
    synza_plan_version ||..o{ synza_stripe_plan : planVersion
    synza_customer ||..o{ synza_stripe_invoice : customer
    synza_customer ||..o{ synza_stripe_payment_method : customer
```

Each edge shows an `s.rel` declaration. On the left, `||` means required and `|o` means optional. On the right, `o{` means zero or more rows can refer to the same row. These declarations do not prove uniqueness or acceptance.

Each row has a native UUID (`id`). `synza_customer.customerId` holds the host identifier. `synzaCustomerId` refers to the original `synza_customer.id`, including in retained Activity. Reuse of a host identifier does not transfer ownership.

Core uses `providerCustomerId` for the provider's Customer identifier. The Stripe adapter uses `stripeCustomerId` for the same identifier. It does not identify a Synza Customer lifetime.

`synza_feature.featureId` holds the host identifier. Plan inclusions and Entitlements refer to `synza_feature.id` as `synzaFeatureId`.

`subscriptionId` identifies a Synza Subscription row. `selectionId` identifies selected terms. `assignmentId` identifies an accepted assignment. The same row can serve both roles. `stripeSubscriptionId` identifies the external Subscription.

Core names external Price and Payment Method references `providerPriceId` and `providerPaymentMethodId`. The adapter uses `stripePriceId` and `stripePaymentMethodId` for Stripe records. A binding retains the original `stripeStartInvoiceId` separately from a pending `stripeReplacementInvoiceId`.

Configured prices use `amount`. Declared and stored Plan prices retain `amountCents`. Internal offers and Purchase terms use `unitAmountCents` and `totalAmountCents`. Invoice observations use the currency's minor units. Usage consumes Feature units, not money.

- `synza_purchase` stores Customer and Plan-version UUIDs without declaring those relations.
- `synza_stripe_purchase` stores a Purchase UUID and provider payment references without declaring relations.
- `synza_activity_log` retains optional historical UUIDs without requiring live related records.
- `synza_stripe_webhook_event` is standalone. It records event and resource identity and the processing result. The original normalized `payload`, observation time and outcome count support [[webhookProcessing#Operator diagnostics]]. Correlation fields declare no relations.
- `synza_plan_version` requires `commercialHash`. Configuration computes it once per Plan. [Commercial lookup and serializable acceptance](../packages/synza/src/catalog/versions.ts) use `(planId, commercialHash)` to enforce uniqueness. The separate `(planId, version)` index supports numbering. Captured terms reference the exact version UUID.

## Core relationships

Plans retain exact versions and inclusion terms. Customers receive Entitlements from Subscriptions or accepted Purchases.

| Concept                        | Meaning and rule owner                                                                                                                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer                       | Billing identity and accepted profile, separate from provider identity. [[customer#Customer identity]] owns identity rules.                                                                                     |
| Plan and Plan version          | Logical offer and retained exact terms. [[catalog#Publish and update Plans#Plan versions]] owns version identity and changes.                                                                                   |
| Feature and Plan feature terms | Reusable capability and version-specific inclusion terms. [[catalog#Define Features]] and [[catalog#Include Features in Plans]] own kind, units, limits, and resets.                                            |
| Group                          | Optional alternatives among Plans, not a required storage entity. [[catalog#Group Plans]] owns subscription exclusivity; [[catalog#Choose default Plans]] owns defaults. Purchases occupy no subscription slot. |
| Subscription                   | A selection becomes a Customer assignment to one exact Plan version at activation. [[subscription]] owns activation, eligibility, replacement, and ending.                                                      |
| Purchase                       | One-time Plan purchase without a Subscription. [[purchase]] owns captured terms, accepted payment, and grants.                                                                                                  |
| Entitlement                    | Allocation from exactly one Subscription or accepted Purchase, with matching Customer ownership. [[entitlement#Check Feature access]] owns source and Feature constraints.                                      |

[[entitlement#Grant allocations]] requires one source per Entitlement despite both schema relations being optional. The allocation stores the granted limit and, for recurring units, the reset interval and next reset boundary.

A Customer can hold several allocations for the same Feature. Effective access and combined balance are derived, not another authoritative allocation.

## Selections and lifecycle

[[subscription#New subscriptions#Activation]] distinguishes requested terms from accepted assignments. A [[subscription#Change the billing cycle|cycle change]] changes the applied cycle without replacing the assignment.

- [[subscription#Resume]] covers withdrawal of confirmed future intent without replacing the assignment.
- [[subscription#Change a Plan#Replacement allowances]] owns target grants and preserved source accounting.
- [[purchase#Buy a Plan]] and [[purchase#Handle uncertain payment]] separate new purchases from continuation of captured purchases. [[stripe#Operation identity and correlation]] owns provider references.

## Provider records

Provider associations, mappings, observations, and receipts support core billing decisions. They do not replace core assignment or allowance authority.

| Responsibility                                                                 | Owning contract                                                           |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Customer association and profile synchronization                               | [[customer#Synchronize with Stripe]], [[stripe#Customer synchronization]] |
| Exact-version catalog mapping and shared external Prices                       | [[stripe#Catalog publication]], [[catalogPublication]]                    |
| Provider subscription, payment, Checkout, schedule, and assignment correlation | [[stripe#Subscription operations]], [[stripe#Verification by operation]]  |
| Invoice observations, with no required assignment link                         | [[invoice#Synchronize invoice observations]]                              |
| Saved instruments and observed Customer preference | [[customer#Observe saved payment methods]] |
| Event completion, unresolved diagnostics and terminal evidence | [[webhookProcessing#Retention and removal]] |

One Stripe Subscription can span several assignments. Free assignments need no provider subscription.

Stripe `status` and item period dates record observations. Synza applies [[subscription#Renewal and payment failure]] to decide eligibility. Item periods do not set access or allowance deadlines.

`synza_purchase` records the optional `requestId`, quantity, [[purchase#Payment interaction|authorized interaction]] and selected route, including an unavailable route. `synza_stripe_purchase` retains [[stripe#Operation identity and correlation|payment references]] when known. A route or reference does not prove settlement.

`synza_stripe_plan` maps an exact Plan version and price choice to a Stripe Price. Recurring choices include the interval and count. A shared Stripe Price does not identify local inclusion terms.

`synza_stripe_customer` requires `stripeCustomerId`. `preferenceObservedAt` is absent until Stripe reports a preference. A cleared preference retains its timestamp without `observedDefaultStripePaymentMethodId`. Each `synza_stripe_payment_method` requires its own `observedAt`. Reads derive `isDefault` for display only.

[[webhookDelivery#Stored delivery authentication]] owns authenticated request bytes for relay delivery and replay.

## Activity records

Selected occurrences remain separate from current billing state and webhook diagnostics.

[[activity#Scope]] selects `synza_activity_log`; [[activity#Activity kinds]] selects captured occurrences. [[activity#Retention and deletion]] preserves original native Customer attribution without requiring a live Customer row.

Activity records grant no access, drive no billing replay, and establish no complete payment history.

## Representation boundary

Contracts define required behavior. The schema diagram describes declarations; it does not establish contract enforcement or complete purchase representation.

[[storage#Billing state]] owns storage responsibilities; [[storage#Exact quantity representation]] owns exact quantities. [[boundaries#Execution layers]] distinguishes observations from accepted facts.

Representation changes, uniqueness enforcement, query plans, migrations, and new APIs require separate review and approval.
