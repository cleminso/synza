# Subscription implementation

Complete Plan selection, accepted assignments, and reconciliation for existing Customers, including the agreed Stripe transition paths.

## Contents

- [Transition implementation](#transition-implementation)
- [Missing integration](#missing-integration)
- [Verification](#verification)

## Transition implementation

Agreed transition executors preserve captured intent through continuation and removal.

- [x] [done] Remove duplicate and implementation-layout test cases.
  - Outcome: existing consumer-level checks replace weaker helper, schema-layout, and repeated happy-path cases. No replacement test framework or production behavior was added.
  - Evidence: [receipt recovery](../packages/stripe/test/webhook/receipt.test.ts), [retained DELETE recovery](../packages/stripe/test/customer/removalAdmission.test.ts), [invoice rollback](../packages/stripe/test/invoice/refresh.test.ts), and [report acceptance](../packages/synza/test/entitlement/report.test.ts) retain distinct failure and replay guarantees.

- [x] [done] Resolve the stored-state implementation review findings.
  - Outcome: admitted DELETE recovery no longer needs commercial history. Never-sent Checkout proof survives failed DELETE; purchase closure remains atomic with notification completion. Execution and summary reads reject competing core creators even when a Stripe extension is missing. Report and observation retries preserve accepted state.
  - Outcome: generated storage types and shared derivation replace duplicate declarations and forwarding wrappers. Receipt admission validates normalized work once; renewal processing still verifies the original invoice and complete provider lines.
  - Contracts: [Customer removal](../lat.md/architecture/stripeExecution.md#customer-removal-coordination), [local summaries](../lat.md/interfaces/billingReads.md#customer-summaries), and [renewal admission](../lat.md/interfaces/stripeNotifications.md#notifications-and-reconciliation).
  - Evidence: [DELETE recovery](../packages/stripe/test/customer/removalAdmission.test.ts), [summary boundaries](../packages/stripe/test/subscription/localRead.test.ts), [admission rollback](../packages/stripe/test/checkout/creation.test.ts), [observation fencing](../packages/stripe/test/subscription/observation.test.ts), [report races](../packages/synza/test/entitlement/report.test.ts), and [signed admission](../packages/stripe/test/webhook/ingress.test.ts) use native Jazz with provider doubles.
  - Limits: local Jazz and provider doubles only. Live-provider, abrupt-crash, and existing-store migration guarantees are unchanged.

- [x] [done] Implement and validate the approved stored-state audit across core and Stripe.
  - Contracts: [core representation](../lat.md/architecture/schema.md#representation-status), [purchase persistence](../lat.md/architecture/schema.md#core-tables), [Stripe extension](../lat.md/architecture/stripeSchema.md#subscription-linkage), [webhook work](../lat.md/architecture/stripeSchema.md#webhook-event), and [selected notifications](../lat.md/interfaces/stripeNotifications.md#notifications-and-reconciliation).
  - Outcome: core owns purchase storage, replay, and occupancy; provider extensions retain recovery facts. Unique creating owners retain observations with fresh revision fences. Customer destination scope remains available through cleanup. Defaults, copied limits, receipt totals, and generic timestamps are removed. Pending-action and webhook facts use readable inline columns in matching fresh-store baselines.
  - Evidence: [core persistence](../packages/synza/test/subscription/purchaseStorage.test.ts), [canonical observations and resumed renewal](../packages/stripe/test/subscription/observation.test.ts), [retained-version replay](../packages/stripe/test/checkout/creation.test.ts), [receipt completion](../packages/stripe/test/webhook/receipt.test.ts), [invoice races](../packages/stripe/test/invoice/refresh.test.ts), and [allowance conservation](../packages/synza/test/entitlement/accounting.test.ts).
  - Limits: native Jazz memory and clean SQLite reopen with Stripe HTTP doubles establish local behavior only. Live Stripe, abrupt crash loss, remote authority, and existing-store migration remain unverified or excluded. No new public API, blanket history pruning, expiry, sender takeover, workflow engine, or dependencies.

- [x] [done] Simplify subscription recovery state while preserving closure and retry safety.
  - Contracts: [source preparation](../lat.md/architecture/stripeExecution.md#subscription-change-coordination), [Stripe closure](../lat.md/interfaces/stripe.md#subscription-operations), and [purchase closure](../lat.md/domain/purchases.md#retention-and-closure).
  - Outcome: derived identities, native progress, and sender revisions reduce retained state under [Subscription linkage](../lat.md/architecture/stripeSchema.md#subscription-linkage). Required retry inputs remain; completed-step reentry preserves later intent.
  - Resume outcome: current clearance replaces old-period equality, and retired prerequisites preserve progress through acceptance under [source preparation](../lat.md/architecture/stripeExecution.md#subscription-change-coordination).
  - Closure outcome: reasoned `closedWithoutActivation` replaces `terminalUnpaid`. [Stripe closure](../lat.md/interfaces/stripe.md#subscription-operations) removes the blanket invoice veto and permits historical paid allocations without weakening positive acceptance.
  - Evidence: [source preparation](../packages/stripe/test/subscription/preparedSource.test.ts), [old-intent protection](../packages/stripe/test/subscription/scheduleState.test.ts), [schedule closure](../packages/stripe/test/subscription/scheduleNotification.test.ts), [upgrade closure](../packages/stripe/test/subscription/upgradePurchase.test.ts), and [sender ownership](../packages/stripe/test/subscription/senderOwnership.test.ts).
  - Limits: native Jazz and Stripe doubles establish local behavior only. Incompatible-upgrade recovery, live Stripe, abrupt crash, and existing-store migration remain unverified or excluded. Refunds remain host-managed; no financial mutation, automatic takeover, or public recovery API is added.

- [x] [done] Replace saved purchase input with retained native identity and request-owned Checkout destinations.
  - Contracts: [Purchases](../lat.md/domain/purchases.md) and [Return destinations](../lat.md/interfaces/billingApi.md#return-destinations).
  - Outcome: same-key replay matches native `requestedPlanId` without a new Catalog read; exact target, source, and outcome remain stable. No saved purchase-input JSON, base, or operation-level URLs remain.
  - Outcome: changed invocation URLs preserve an existing Session. Frozen URLs require current approval for resend or Checkout continuation; terminal replay and payment processing have no navigation gate.
  - Evidence: [core admission](../packages/synza/test/subscription/purchaseAdmission.test.ts) uses transaction and capability doubles. [Checkout creation and replay](../packages/stripe/test/checkout/creation.test.ts) uses native Jazz and Stripe transport doubles; [accepted request evidence](../packages/stripe/test/subscription/acceptedRequestEvidence.test.ts) uses native Jazz.
  - Limits: local evidence only; live-provider, crash-loss, remote-authority, and existing-store migration guarantees remain unverified or outside scope. First creation for an unprepared Checkout needs authorized caller context. No autonomous first-creation feature or public API is added.
  - Related work: [Stripe recovery](stripeExecution.md#remote-mutation-recovery) owns native verified correlation and sender-safe JSON deletion without changing `requestedPlanId`. [Billing API](billingApi.md) owns HTTP boundary parity.

- [x] [done] Enable cross-currency admission, Checkout continuation, source cancellation, and verified terminal closure.
  - Outcome: signed notification processing completes the captured purchase without another host call. Commands and notifications preserve original request identities, source lifecycle correlation, and atomic replacement under the [Stripe contract](../lat.md/interfaces/stripe.md#subscription-operations). Terminal unpaid evidence permits closure without replacement.
  - Evidence: [cross-currency checks](../packages/stripe/test/subscription/crossCurrency.test.ts) cover automatic processing, retained-request recovery, exact allowance replacement, rollback, replay, and stale deliveries.
  - Limits: native Jazz and Stripe HTTP doubles. Unknown cancellation grants no target access. Live Stripe and cross-process acceptance remain unverified.
- [x] [done] Connect disabled-Customer recovery for retained paid purchase paths to [Stripe cleanup](stripeExecution.md#remote-mutation-recovery), not activation.

## Missing integration

Connect existing operations without rebuilding selection or reconciliation.

- [x] [done] Connect existing subscribe execution to public supplied-Jazz instances through [Setup](setup.md). The [configured-host check](../packages/cli/test/integration.test.ts) exercises Free selection; [lifecycle checks](../packages/stripe/test/setup/billingLifecycle.test.ts) recover accepted notification work through public scoped creation.

## Verification

Keep verification separate from missing modules.

- [ ] [ready] Verify remaining selection cases, concurrent admission, captured-intent replay, delayed/stale evidence, payment failures, cross-currency closure, and uncertain acceptance as their executors become available.

Complete when: existing Customers can select or resume Plans and receive the agreed accepted, scheduled, interaction-required, or pending results without bypassing verified acceptance.

Owners: [Subscriptions](../lat.md/domain/subscriptions.md), [Purchases](../lat.md/domain/purchases.md), [Selection](../lat.md/journeys/selectPlan.md), [Reconciliation](../lat.md/journeys/reconcileSubscription.md), [Stripe operations](../lat.md/interfaces/stripe.md#subscription-operations), [Purchase admission](../lat.md/architecture/storage.md#purchase-admission).

Dependencies: [Catalog](catalog.md) readiness, [Customers](customers.md), [Allowance](allowances.md) accounting, [Stripe recovery](stripeExecution.md), and [Billing API](billingApi.md) integration. Free-default setup remains Customers-owned.

Exclusions: HTTP, browser, and configured-instance wiring. [Stripe execution](stripeExecution.md) owns delivery processing and recovery; [Setup](setup.md) owns processor lifecycle.

Implemented: [subscribe](../packages/stripe/src/subscription/subscribe.command.ts) supports Free selection, initial/Free-to-paid Checkout, same-Plan no-op/resume, paid-to-Free scheduling, same-currency paid scheduling, immediate same-interval paid upgrades, and different-Plan cross-currency Checkout.

[Core admission](../packages/synza/src/subscription/purchaseAdmission.service.ts) previously captured identity, exact versions, and return destinations. The completed retained native identity and request-owned Checkout destination work above supersedes operation-level destination capture; prior evidence does not verify the replacement. The [Stripe binding](../packages/stripe/src/subscription/purchase.binding.ts) supplies transaction-local facts and provider continuation after acceptance.

- [x] [done] Bind configured subscribe to core with purchase capabilities, not a replacement operation. Preserve direct Stripe exports and shared [error encoding](../packages/synza/src/error/billingOperationError.ts).
  - Evidence: [callback checks](../packages/stripe/test/subscription/callbacks.test.ts) and [runtime admission](../packages/stripe/test/setup/admission.test.ts).
  - Limits: local Jazz and provider doubles; live Stripe and cross-process acceptance remain unverified.

Transaction-local [purchase facts](../packages/stripe/src/subscription/purchase.storage.ts) and [paid-source reads and clearance](../packages/stripe/src/subscription/paidPurchase.storage.ts) are separate from executor dispatch. This changes dependencies, not billing behavior.

Paid preparation reuses core selection's source and exact versions within the same transaction attempt. Later acceptance checks still reread current facts.

- [x] [done] Clarify initial paid Checkout execution without changing host APIs or runtime reads.
  - Evidence: [creation and same-key replay](../packages/stripe/test/checkout/creation.test.ts), [shared execution types](../packages/stripe/src/subscription/purchaseExecution.model.ts), reused core purchase facts, and [direct callback checks](../packages/stripe/test/subscription/callbacks.test.ts) without configured runtime setup.
  - Limits: local Jazz and a Stripe HTTP double. Live Stripe and cross-process acceptance remain unverified. Checkout and paid request workflows remain separate.

[Checkout verification](../packages/stripe/src/checkout/evidence.provider.ts) supplies terms and settlement evidence for atomic assignment, Allowance, and invoice acceptance. Scheduled-Free and paid scheduled notification acceptance reuse reconciliation. [Stripe execution](stripeExecution.md) owns their verification evidence. Its [invoice consumer](../packages/stripe/src/webhook/consumeInvoicePaid.ts) connects historical settlement to atomic coverage and Allowance renewal.

- [x] [done] Compose evidence preparation in Effect with separate notification binding, observation, verification, and acceptance. [Subscription](../packages/stripe/src/subscription/evidence.provider.ts) and [upgrade](../packages/stripe/src/subscription/upgradeEvidence.provider.ts) payment checks remain separate from [applied-term checks](../packages/stripe/src/subscription/terms.provider.ts). Invoice revisions fence stale acceptance.
  - Evidence: [verification interruption and pagination checks](../packages/stripe/test/subscription/upgradeEvidence.test.ts), [recovery interruption checks](../packages/stripe/test/subscription/upgradePending.test.ts), and [binding checks](../packages/stripe/test/subscription/upgradePurchase.test.ts).
  - Limits: interruption stops dependent work and later pagination, not in-flight SDK requests. Validation uses local Jazz and Stripe HTTP doubles, not live Stripe.

Limits: remaining recovery work is listed above. Existing-store upgrades, live Stripe, and cross-process acceptance remain unverified. Supplied-Jazz startup and financial notification consumers exist; public financial queries remain with [Billing API](billingApi.md).

- [x] [done] Execute [immediate upgrades](../packages/stripe/src/subscription/upgradePurchase.service.ts) with shared notification acceptance and disabled-Customer cleanup.
  - Outcome: captured upgrades use the installed SDK anchor shape. Malformed observations return unknown outcomes. Legacy anchor parameters and excess frozen billing fields are rejected before retry or activation.
  - Evidence: [upgrade checks](../packages/stripe/test/subscription/upgradePurchase.test.ts), [invoice checks](../packages/stripe/test/subscription/upgradeEvidence.test.ts), [removal checks](../packages/stripe/test/customer/upgradeRemoval.test.ts), and [source renewal and termination checks](../packages/stripe/test/subscription/upgradeSourceRenewal.test.ts).
  - Limits: Stripe HTTP doubles and a regenerated fresh-store fixture. Existing-store migration, live Stripe, and a later upgrade after renewal remain unverified.

Verification: disposable native Jazz memory probes cover activation, temporal eligibility, replay, occupancy, rollback, uncertain acceptance, and accounting order. Provider HTTP, transition, and destination doubles were used. Live Stripe and complete lifecycle recovery remain unverified.
