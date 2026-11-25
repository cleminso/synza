# Subscription implementation

Complete Plan selection, accepted assignments, and reconciliation for existing Customers, including the agreed Stripe transition paths.

## Missing implementation

Complete the remaining agreed transition executors.

- [ ] [ready] Implement immediate paid upgrades, including future-intent cleanup, prorated pending updates, and verified payment/applied-term acceptance.
- [ ] [ready] Complete and enable cross-currency admission, continuation, source cancellation, and verified terminal closure. Preserve original identities and confirmed progress.
- [ ] [ready] Connect disabled-Customer purchase completions to [Stripe cleanup](stripeExecution.md), not activation.

## Missing integration

Connect existing operations without rebuilding selection or reconciliation.

- [ ] [ready] Connect Checkout, pending-update, schedule, and remaining lifecycle notifications to their existing operations through [Stripe execution](stripeExecution.md). Renewal notification integration is implemented.
- [ ] [ready] Connect operations to public configured instances through [Setup](setup.md) and [Billing API](billingApi.md). Their ledgers own that wiring.

## Verification

Keep verification separate from missing modules.

- [ ] [ready] Verify remaining selection cases, concurrent admission, captured-intent replay, delayed/stale evidence, payment failures, cross-currency closure, and uncertain acceptance as their executors become available.

Complete when: existing Customers can select or resume Plans and receive the agreed accepted, scheduled, interaction-required, or pending results without bypassing verified acceptance.

Owners: [Subscriptions](../lat.md/domain/subscriptions.md), [Purchases](../lat.md/domain/purchases.md), [Selection](../lat.md/journeys/selectPlan.md), [Reconciliation](../lat.md/journeys/reconcileSubscription.md), [Stripe operations](../lat.md/interfaces/stripe.md#subscription-operations), [Purchase admission](../lat.md/architecture/storage.md#purchase-admission).

Dependencies: [Catalog](catalog.md) readiness, [Customers](customers.md), [Allowance](allowances.md) accounting, [Stripe recovery](stripeExecution.md), and [Billing API](billingApi.md) integration. Free-default setup remains Customers-owned.

Exclusions: HTTP, browser, and configured-instance wiring. [Stripe execution](stripeExecution.md) owns delivery processing and recovery; [Setup](setup.md) owns processor lifecycle.

Implemented: [subscribe](../packages/stripe/src/subscriptions/subscribe.command.ts) supports Free selection, initial/Free-to-paid Checkout, same-Plan no-op/resume, paid-to-Free scheduling, and same-currency paid scheduling. [Admission](../packages/stripe/src/subscriptions/admitPurchase.command.ts) captures identity, exact versions, and return destinations. [Checkout verification](../packages/stripe/src/subscriptions/checkoutEvidence.ts) supplies terms and settlement evidence for atomic assignment, Allowance, and invoice acceptance. Scheduled-Free and paid scheduled notification acceptance reuse reconciliation; [Stripe execution](stripeExecution.md) owns their verification evidence. Its [invoice consumer](../packages/stripe/src/webhook/consumeInvoicePaid.ts) connects historical settlement to atomic coverage and Allowance renewal.

Limits: immediate paid upgrades and new or unresolved cross-currency execution are disabled; currency cleanup/recovery remains unaccepted. General financial consumers and public runtime initialization remain unfinished.

Verification: disposable native Jazz memory probes cover activation, temporal eligibility, replay, occupancy, rollback, uncertain acceptance, and accounting order. Provider HTTP, transition, and destination doubles were used. Live Stripe and complete lifecycle recovery remain unverified.
