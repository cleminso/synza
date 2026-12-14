# Synza data model

This reference connects billing concepts, current records, and owning contracts.

## Contents

Read the relationships, then follow the rule owners for constraints and transitions.

- [Record structure](#record-structure)
- [Core relationships](#core-relationships)
- [Selections and lifecycle](#selections-and-lifecycle)
- [Provider records](#provider-records)
- [Activity records](#activity-records)
- [Representation boundary](#representation-boundary)

## Record structure

The diagram shows records and declared relations from [[packages/synza/src/jazz/billing.schema.ts#billingTables|the billing schema]] and [[packages/stripe/src/jazz/stripe.schema.ts#stripeTables|the Stripe schema]].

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

Each row has a native UUID (`id`). Public IDs are strings. For example, `synza_customer.customerId` holds the host's public ID. `synza_subscription.customerId` holds the native `synza_customer.id`. The same distinction applies to `synza_feature.featureId` and `synza_entitlement.featureId`.

- `synza_purchase` stores Customer and Plan-version UUIDs without declaring those relations.
- `synza_stripe_purchase` stores a Purchase UUID and provider payment references without declaring relations.
- `synza_activity_log` retains optional historical UUIDs without requiring live related records.
- `synza_stripe_webhook_event` is standalone. Event and resource identity, verified payload, processing claims, and results belong to the receipt; correlation fields declare no relations.
- `synza_plan_version` stores `planId`, optional `groupId`, and price choices. Versions of the same Plan share `planId`. Each version has its own native UUID.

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

Each Entitlement requires exactly one source, despite both schema relations being optional. Subscription allocations resolve one inclusion from the assigned version; Purchase allocations retain accepted purchase and exact inclusion terms. There is no declared Entitlement-to-inclusion relation.

A Customer can hold several allocations for the same Feature. Effective access and combined balance are derived, not another authoritative allocation.

## Selections and lifecycle

`synza_subscription.phase` describes a selection. The row becomes an assignment only when Synza accepts activation. Its native ID stays the same.

- `pending` and `scheduled` selections grant no access or allocations. See [[subscription#New subscriptions#Plan selection]] and [[subscription#Replace a scheduled change#Scheduled activation]].
- `accepted` records activation. Access also requires a present Customer, core `eligibility` of `eligible`, and no effective cutoff (`accessEndsAt`) or end (`endedAt`). Temporary ineligibility does not end the assignment.
- `closed` selections grant no access or allocations. See [[subscription#Pending payments and unknown outcomes]].

`billingInterval` and `billingIntervalCount` select a recurring cycle on the exact Plan version. Free selections omit both fields. For a [[subscription#Change the billing cycle|cycle change]], the assignment holds the applied cycle. A separate selection holds the requested cycle and boundary. It closes without becoming an assignment.

- [[subscription#Resume]] owns clearing pending intent without replacing the assignment.
- [[subscription#Change a Plan#Replacement allowances]] owns target grants and preserved source accounting.
- [[purchase#Buy a Plan]] and [[purchase#Handle uncertain payment]] separate new purchases from continuation of captured purchases. [[stripe#Operation identity and correlation]] owns provider references.

These distinctions do not require one table per concept or a generic operation journal.

## Provider records

Provider associations, mappings, observations, and receipts support core billing decisions. They do not replace core assignment or allowance authority.

| Responsibility                                                                 | Owning contract                                                           |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Customer association and profile synchronization                               | [[customer#Synchronize with Stripe]], [[stripe#Customer synchronization]] |
| Exact-version catalog mapping and shared external Prices                       | [[stripe#Catalog publication]], [[catalogPublication]]                    |
| Provider subscription, payment, Checkout, schedule, and assignment correlation | [[stripe#Subscription operations]], [[stripe#Verification by operation]]  |
| Invoice observations, with no required assignment link                         | [[invoice#Synchronize invoice observations]]                              |
| Saved payment-method observations and terminal detachment                      | [[paymentMethod#Synchronize saved payment methods]]                       |
| Verified webhook identity, correlations, claims, and processing result         | [[webhook]], [[webhookProcessing]]                                        |

One Stripe subscription can span several local assignments. `synza_stripe_subscription.currentAssignmentId` is absent before activation. It can still identify the last paid assignment after access ends. Free assignments need no provider subscription.

Stripe `status` and item period dates record observations. Synza applies [[subscription#Renewal and payment failure]] to decide eligibility. Item periods do not set access or allowance deadlines.

`synza_stripe_purchase.paymentRoute` retains the selected [[stripe#Payment route selection|payment route]] (`direct` or `checkout`) even when both Stripe IDs are unknown. Separate indexes support lookup by Purchase ID, Checkout Session ID, or PaymentIntent ID.

`synza_stripe_plan` maps an exact Plan version and price choice to a Stripe Price. Recurring choices include the interval and count. A shared Stripe Price does not identify local inclusion terms.

[[paymentMethod#Synchronize saved payment methods]] requires terminal detachment. The `synza_stripe_payment_method` schema describes saved methods. It does not prove that delayed observations cannot restore a detached method.

A webhook receipt is not a universal request foreign key. [[webhookProcessing#Retention and removal]] separates receipt processing evidence from payloads kept for diagnosis. [[webhookDelivery#Stored delivery authentication]] separately owns authenticated request bytes for relay delivery and replay.

## Activity records

Selected occurrences remain separate from current billing state and mutable webhook processing.

[[activity#Scope]] selects `synza_activity_log`; [[activity#Activity kinds]] selects captured occurrences. [[activity#Retention and deletion]] preserves original native Customer attribution without requiring a live Customer row.

Activity records grant no access, drive no billing replay, and establish no complete payment history.

## Representation boundary

Contracts define required behavior. The schema diagram describes declarations; it does not establish contract enforcement or complete purchase representation.

[[storage#Billing state]] owns storage responsibilities; [[storage#Exact quantity representation]] owns exact quantities. [[boundaries#Execution layers#Domain building blocks]] separates domain meaning from technical mechanisms.

Representation changes, uniqueness enforcement, query plans, migrations, and new APIs require separate review and approval.
