# Implementation guide

Start with the first unfinished outcome. Use Lat for decisions and Todo for progress.

## Contents

- [Document owners](#document-owners)
- [Open work](#open-work)
- [Work method](#work-method)

## Document owners

[Lat](../lat.md/lat.md) owns approved rules, scenarios, rationale, and compatibility constraints. Responsibility ledgers own implementation scope, tasks, dependencies, progress, blockers, and verification evidence. Todo links to Lat, not the reverse.

## Open work

Use this order as a guide. Start with Free billing. Add shared code when an operation needs it.

1. Publish a [Free catalogue](../lat.md/architecture/cataloguePublication.md) from [Plan declarations](../lat.md/domain/catalog.md).
2. Save a [Customer](../lat.md/domain/customer.md) with a [Free assignment](../lat.md/domain/subscription.md) and its [allowances](../lat.md/domain/entitlement.md).
3. Read the Customer, [check access and report usage](../lat.md/architecture/allowance.md).
4. Connect the catalogue and Customers to [Stripe](../lat.md/interfaces/stripe.md).
5. Support [paid subscriptions](../lat.md/journeys/selectPlan.md) and [one-time purchases](../lat.md/domain/purchase.md).
6. Synchronize and list [invoices](../lat.md/domain/invoice.md) and [payment methods](../lat.md/domain/paymentMethod.md).
7. Verify billing outcomes with [simulation](../lat.md/interfaces/simulation.md).

Include [runtime](../lat.md/interfaces/runtime.md), [CLI](../lat.md/interfaces/cli.md), [API](../lat.md/interfaces/billingApi.md), [webhook processing](../lat.md/architecture/webhookProcessing.md), and [activity](../lat.md/domain/activity.md) work with the first outcome that needs it.

## Work method

1. Read the owning contracts and [architecture boundaries](../lat.md/architecture/boundaries.md). Work by responsibility across packages.
2. Break down only the active outcome. Create a linked ledger only if work must carry across sessions. Record the next step, dependencies, and concrete blockers there. Link to Lat instead of copying rules or scenarios.
3. Verify the outcome through its intended interface. Record evidence and remaining gaps. Mark an outcome complete only when its required checks pass.

Distinguish these facts when reporting progress. Record only applicable evidence.

| Claim | Evidence |
| --- | --- |
| Specified | Link to the owning Lat section. |
| Implemented | Link to the production code. |
| Locally verified | Name the passing checks, conditions, and test doubles. |
| Provider verified | State what actual Stripe execution confirmed and in which mode. |
