# Subscription implementation

Complete Plan selection, accepted assignments, and reconciliation for existing Customers, including the agreed Stripe transition paths.

## Missing implementation

Complete the remaining agreed transition executors.

- [ ] [ready] Complete and enable cross-currency admission, continuation, source cancellation, and verified terminal closure. Preserve original identities and confirmed progress.
- [ ] [ready] Complete disabled-Customer recovery for remaining purchase paths through [Stripe cleanup](stripeExecution.md), not activation.

## Missing integration

Connect existing operations without rebuilding selection or reconciliation.

- [ ] [ready] Connect operations to public configured instances through [Setup](setup.md) and [Billing API](billingApi.md). Their ledgers own that wiring.

## Verification

Keep verification separate from missing modules.

- [ ] [ready] Verify remaining selection cases, concurrent admission, captured-intent replay, delayed/stale evidence, payment failures, cross-currency closure, and uncertain acceptance as their executors become available.

Complete when: existing Customers can select or resume Plans and receive the agreed accepted, scheduled, interaction-required, or pending results without bypassing verified acceptance.

Owners: [Subscriptions](../lat.md/domain/subscriptions.md), [Purchases](../lat.md/domain/purchases.md), [Selection](../lat.md/journeys/selectPlan.md), [Reconciliation](../lat.md/journeys/reconcileSubscription.md), [Stripe operations](../lat.md/interfaces/stripe.md#subscription-operations), [Purchase admission](../lat.md/architecture/storage.md#purchase-admission).

Dependencies: [Catalog](catalog.md) readiness, [Customers](customers.md), [Allowance](allowances.md) accounting, [Stripe recovery](stripeExecution.md), and [Billing API](billingApi.md) integration. Free-default setup remains Customers-owned.

Exclusions: HTTP, browser, and configured-instance wiring. [Stripe execution](stripeExecution.md) owns delivery processing and recovery; [Setup](setup.md) owns processor lifecycle.

Implemented: [subscribe](../packages/stripe/src/subscription/subscribe.command.ts) supports Free selection, initial/Free-to-paid Checkout, same-Plan no-op/resume, paid-to-Free scheduling, same-currency paid scheduling, and immediate same-interval paid upgrades.

[Core admission](../packages/synza/src/subscription/purchaseAdmission.service.ts) captures identity, exact versions, and return destinations. [Core selection](../packages/synza/src/subscription/subscribe.service.ts) coordinates local acceptance through the [Stripe binding](../packages/stripe/src/subscription/purchase.binding.ts). Provider continuation runs after acceptance.

[Checkout verification](../packages/stripe/src/checkout/evidence.provider.ts) supplies terms and settlement evidence for atomic assignment, Allowance, and invoice acceptance. Scheduled-Free and paid scheduled notification acceptance reuse reconciliation. [Stripe execution](stripeExecution.md) owns their verification evidence. Its [invoice consumer](../packages/stripe/src/webhook/consumeInvoicePaid.ts) connects historical settlement to atomic coverage and Allowance renewal.

Limits: new or unresolved cross-currency execution is disabled; currency cleanup/recovery remains unaccepted. General financial consumers and public runtime initialization remain unfinished.

- [x] [done] Execute [immediate upgrades](../packages/stripe/src/subscription/upgradePurchase.service.ts) with shared notification acceptance and disabled-Customer cleanup.
  - Evidence: [upgrade checks](../packages/stripe/test/subscription/upgradePurchase.test.ts), [invoice checks](../packages/stripe/test/subscription/upgradeEvidence.test.ts), [removal checks](../packages/stripe/test/customer/upgradeRemoval.test.ts), and [source renewal and termination checks](../packages/stripe/test/subscription/upgradeSourceRenewal.test.ts).
  - Limits: Stripe HTTP doubles and a regenerated fresh-store fixture. Existing-store migration, live Stripe, and a later upgrade after renewal remain unverified.

Verification: disposable native Jazz memory probes cover activation, temporal eligibility, replay, occupancy, rollback, uncertain acceptance, and accounting order. Provider HTTP, transition, and destination doubles were used. Live Stripe and complete lifecycle recovery remain unverified.
