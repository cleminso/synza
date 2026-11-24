# Subscription implementation

Complete Plan selection, accepted assignments, and reconciliation for existing Customers, including the agreed Stripe transition paths.

- [ ] [ready] Implement purchases and the agreed Subscription lifecycle.
  - Next action: connect remaining paid scheduled activation and renewal paths through [Stripe execution](stripeExecution.md).
  - Steps:
    - [x] Implement local request identity, exact-version/source references, destination capture, replay, and occupancy/removal checks.
    - [x] Implement trusted Promise/Effect `subscribe` for initial Free, Free-to-Free replacement, and same-Plan no-op, with atomic assignment and Allowance acceptance.
    - [ ] Complete initial/Free-to-paid Checkout through same-key `subscribe` reentry, with captured provider parameters, verified terms/settlement, atomic activation, and disabled-Customer cleanup.
    - [ ] Implement source selection, Group conflicts, independent ungrouped Plans, same-Plan no-op/resume, and immediate/scheduled transitions.
    - [ ] Implement selected Checkout, pending-update, schedule, cancellation, and cross-currency paths, preserving partial cleanup and original-operation progress.
    - [ ] Verify terms and payment evidence; implement accepted coverage, prospective scheduled activation, no-grace behavior, and supported external termination.
    - [ ] Accept assignment changes with Allowances-owned replacement effects; emit lifecycle callbacks only after newly accepted changes.
    - [ ] Verify selection cases, concurrent admission, captured-intent replay, delayed/stale evidence, payment failures, cross-currency closure, and uncertain acceptance.
  - Complete when: existing Customers can select or resume Plans and receive the agreed accepted, scheduled, interaction-required, or pending results without bypassing verified acceptance.

Owners: [Subscriptions](../lat.md/domain/subscriptions.md), [Purchases](../lat.md/domain/purchases.md), [Selection](../lat.md/journeys/selectPlan.md), [Reconciliation](../lat.md/journeys/reconcileSubscription.md), [Stripe operations](../lat.md/interfaces/stripe.md#subscription-operations), [Purchase admission](../lat.md/architecture/storage.md#purchase-admission).

Dependencies: [Catalog](catalog.md) readiness, [Customers](customers.md), [Allowance](allowances.md) accounting, [Stripe recovery](stripeExecution.md), and [Billing API](billingApi.md) integration. Free-default setup remains Customers-owned.

Exclusions: HTTP, browser, and configured-instance wiring. [Stripe execution](stripeExecution.md) owns delivery processing and recovery; [Setup](setup.md) owns processor lifecycle.

Implemented: [subscribe](../packages/stripe/src/subscriptions/subscribe.command.ts) supports Free selection, initial/Free-to-paid Checkout, same-Plan no-op/resume, paid-to-Free scheduling, and same-currency paid scheduling. [Admission](../packages/stripe/src/subscriptions/admitPurchase.command.ts) captures identity, exact versions, and return destinations. [Checkout verification](../packages/stripe/src/subscriptions/checkoutEvidence.ts) supplies terms and settlement evidence for atomic assignment, Allowance, and invoice acceptance. Scheduled-Free notification acceptance reuses reconciliation; [Stripe execution](stripeExecution.md) owns its verification evidence.

Limits: immediate paid upgrades and new or unresolved cross-currency execution are disabled; currency cleanup/recovery remains unaccepted. Paid scheduled activation, renewal, processor execution, and general financial-correlation consumers remain unfinished.

Verification: disposable native Jazz memory probes cover activation, temporal eligibility, replay, occupancy, rollback, uncertain acceptance, and accounting order. Provider HTTP, transition, and destination doubles were used. Live Stripe and complete lifecycle recovery remain unverified.
