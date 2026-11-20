# Subscription implementation

Complete Plan selection, accepted assignments, and reconciliation for existing Customers, including the agreed Stripe transition paths.

- [ ] [ready] Implement purchases and the agreed Subscription lifecycle.
  - Next action: implement captured purchase intent, replay lookup, and atomic admission.
  - Steps:
    - [ ] Implement request identity, captured terms, replay, and occupancy/removal checks before provider work.
    - [ ] Implement source selection, Group conflicts, independent ungrouped Plans, same-Plan no-op/resume, and immediate/scheduled transitions.
    - [ ] Implement selected Checkout, pending-update, schedule, cancellation, and cross-currency paths, preserving partial cleanup and original-operation progress.
    - [ ] Verify terms and payment evidence; implement accepted coverage, prospective scheduled activation, no-grace behavior, and supported external termination.
    - [ ] Accept assignment changes with Allowances-owned replacement effects; emit lifecycle callbacks only after newly accepted changes.
    - [ ] Verify selection cases, concurrent admission, captured-intent replay, delayed/stale evidence, payment failures, cross-currency closure, and uncertain acceptance.
  - Complete when: existing Customers can select or resume Plans and receive the agreed accepted, scheduled, interaction-required, or pending results without bypassing verified acceptance.

Owners: [Subscriptions](../lat.md/domain/subscriptions.md), [Purchases](../lat.md/domain/purchases.md), [Selection](../lat.md/journeys/selectPlan.md), [Reconciliation](../lat.md/journeys/reconcileSubscription.md), [Stripe operations](../lat.md/interfaces/stripe.md#subscription-operations), [Purchase admission](../lat.md/architecture/storage.md#purchase-admission).

Dependencies: [Catalog](catalog.md) readiness, [Customers](customers.md), [Allowance](allowances.md) accounting, [Stripe recovery](stripeExecution.md), and [Billing API](billingApi.md) integration. Free-default setup remains Customers-owned.

Evidence: [Stripe schema](../packages/stripe/src/jazz/stripe.schema.ts) declares operation data; purchase execution is absent. Runtime and provider verification have not run.
