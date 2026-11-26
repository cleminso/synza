# Stripe execution implementation

Complete durable webhook processing and recovery for selected Stripe operations. Domain owners decide billing consequences.

## Missing implementation

Complete the selected event and recovery paths beyond renewal.

- [ ] [ready] Implement recovery envelopes, signed ingress, and consumers for the remaining selected events.
- [ ] [ready] Implement remaining invoice refreshes, deletion/stale protection, payment-method observations, and payment defaults.
- [ ] [ready] Complete original-request recovery for remaining remote mutations and disabled-Customer cleanup. Preserve confirmed progress and original identities; [Subscriptions](subscriptions.md) owns transition executors.

## Missing integration

Connect the scoped runtime to complete host initialization.

- [ ] [ready] Connect the [scoped runtime](../packages/stripe/src/setup/stripe.runtime.ts) to public storage initialization, compatibility checks, and host lifecycle under [Setup](setup.md).
- [ ] [ready] Connect remaining event consumers to automatic processing as they become available.

## Verification

Keep unverified deployment and compatibility guarantees visible.

- [ ] [ready] Verify existing-store envelope upgrades, remaining event recovery inputs, and live-provider behavior after their implementations exist. Live integrations require approval.
- [ ] [ready] Verify remaining remote-outcome recovery and cleanup paths with competing claims, reordered deliveries, interrupted acceptance, and retained blocked evidence.

Complete when: admitted work remains recoverable after restart, selected events produce accepted local effects, and uncertain outcomes do not authorize unsafe repeated remote work. Eventual completion is not promised.

Owners: [Stripe execution](../lat.md/architecture/stripeExecution.md), [Notifications](../lat.md/interfaces/stripeNotifications.md), [Remote acceptance](../lat.md/interfaces/stripe.md#remote-execution-and-local-acceptance), [Stripe schema](../lat.md/architecture/stripeSchema.md), [Transaction acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance).

Dependencies: [Setup](setup.md) owns lifecycle admission; [Subscriptions](subscriptions.md) and [Customers](customers.md) own business operations; [Billing API](billingApi.md) owns financial read interfaces.

Exclusions: [Catalog](catalog.md) owns publication, Product coordination, and Catalog recovery. Reuse common request machinery without duplicating those tasks. Host callbacks remain best-effort.

- [x] [done] Process signed upgrade notifications ([consumer](../packages/stripe/src/webhook/consumeUpgradeNotification.ts)) and retain removal recovery.
  - Evidence: [upgrade checks](../packages/stripe/test/webhook/upgradePurchase.test.ts), [pending-correlation checks](../packages/stripe/test/webhook/upgradePending.test.ts), [ingress checks](../packages/stripe/test/webhook/webhook.ingress.test.ts), and [restart check](../packages/stripe/test/webhook/upgradeRestart.test.ts).
  - Limits: fresh test baseline only; no existing-store migration or live Stripe verification. Missing original-invoice correlation remains unknown under [upgrade recovery](../lat.md/interfaces/stripe.md#subscription-operations).

- [x] [done] Process signed Checkout completion and continue retained removal cleanup without activating disabled Customers.
  - Evidence: [consumer](../packages/stripe/src/webhook/consumeCheckoutCompleted.ts), [Checkout checks](../packages/stripe/test/webhook/checkoutCompleted.test.ts), [ingress checks](../packages/stripe/test/webhook/webhook.ingress.test.ts).
  - Limits: Jazz/SQLite with Stripe HTTP doubles; fresh fixture only. Existing-store upgrades and live Stripe remain unverified.

Implemented: internal [receipt](../packages/stripe/src/webhook/receiveWebhookEvent.ts) and [consumer](../packages/stripe/src/webhook/consumeSubscriptionUpdate.ts) for lifecycle updates and paid/Free scheduled activation, using stored input and accepted claims.

Retained [receipt checks](../packages/stripe/test/webhook/receiveWebhookEvent.test.ts) cover duplicate-state preservation and conflicting input. [Claim checks](../packages/stripe/test/webhook/consumeSubscriptionUpdate.test.ts) reject tokens replaced by accepted reclaim before provider calls, callbacks, or billing changes. These use native Jazz memory and generated tables; transport and callbacks are doubles. [Paid scheduled checks](../packages/stripe/test/webhook/scheduledPaid.test.ts) cover activation, original correlation, retained-request fencing, and atomic rollback.

Disposable native Jazz probes cover deduplication, input/claim checks, concurrent completion, rollback, and reentry. Generated app handles compile against both operations. Provider HTTP and malformed-input reads use doubles. SQLite close/reopen preserves input; it does not prove processor startup recovery or existing-store migration.

- [x] [done] Process Subscription lifecycle and schedule notifications.
  - Evidence: [lifecycle checks](../packages/stripe/test/webhook/scheduledFree.test.ts), [schedule checks](../packages/stripe/test/webhook/scheduleNotifications.test.ts), and [runtime checks](../packages/stripe/test/webhook/stripeBilling.test.ts) cover routing, verified closure, atomic completion, and SQLite restart.
  - Validation: `pnpm check`, local tests, and fixture `generate --check` pass.
  - Limits: Stripe HTTP doubles; newer invoice evidence blocks retirement. Fresh fixture baseline only; no store-upgrade or live-provider verification.

- [x] [done] Connect signed renewal notifications to automatic scoped processing.
  - Evidence: [signed ingress](../packages/stripe/src/webhook/webhook.ingress.ts) accepts supported `invoice.paid` snapshots before acknowledgment. [Indexed discovery](../packages/stripe/src/webhook/discoverWebhookWork.ts), the [processor](../packages/stripe/src/setup/stripe.processor.ts), and [scoped assembly](../packages/stripe/src/setup/stripe.runtime.ts) process receipts without manual dispatch. The [invoice consumer](../packages/stripe/src/webhook/consumeInvoicePaid.ts) accepts verified coverage, Allowances, invoice evidence, and webhook completion atomically.

Focused evidence: [assembled runtime checks](../packages/stripe/test/webhook/stripeBilling.test.ts) cover signed delivery, duplicate receipt, SQLite close/reopen before dispatch, fatal discovery failure, active-verification shutdown, and preservation of supplied storage. [Invoice checks](../packages/stripe/test/webhook/consumeInvoicePaid.test.ts) cover historical attribution, reordered settlement, ownership/input fencing, rollback, and uncertain-completion replay. Provider HTTP uses a read-only double.

Validation: [Setup](setup.md) records the shared focused checks. Fixture `generate --check` passes.

Limits: public initialization, other signed event ingress, existing-store upgrades, and live Stripe remain unverified or unfinished. The generated fixture proves fresh-store compatibility, not an upgrade path.

- [x] [done] Process signed `customer.subscription.updated` through existing lifecycle handling.
  - Evidence: [ingress checks](../packages/stripe/test/webhook/webhook.ingress.test.ts) and [paid lifecycle checks](../packages/stripe/test/webhook/scheduledPaid.test.ts) cover receipt, activation, SQLite restart, and stale-metadata rejection.
  - Validation: `pnpm check`, local tests, and fixture `generate --check` pass.
  - Limits: Jazz/SQLite with Stripe HTTP doubles; no live Stripe or existing-store upgrade verification.

- [x] [done] Cover paid activation and processor reentry after uncertain completion.
  - Evidence: [paid scheduled checks](../packages/stripe/test/webhook/scheduledPaid.test.ts) verify exact target, operation, invoice, and Allowance ownership, retained-request changes during verification, and rollback at completion. [Assembled checks](../packages/stripe/test/webhook/stripeBilling.test.ts) preserve the original unresolved claim, then recover the same event after lease expiry without manual dispatch.
  - Limits: native Jazz and read-only Stripe HTTP doubles. The unknown-verdict fixture rolls back acceptance; it does not simulate an actual network loss. Paid notification ingress and live Stripe remain unverified.

- [x] [done] Connect durable notifications to scheduled-Free reconciliation.
  - Scope: preserve lifecycle processing, bind the original cancellation request, and accept activation, Allowance effects, and webhook completion atomically. No new scheduler or processor runtime.
  - Representation: version `1` with required `kind`, as defined in [Stripe schema](../lat.md/architecture/stripeSchema.md#webhook-event).
  - Evidence: [scheduled-Free checks](../packages/stripe/test/webhook/scheduledFree.test.ts) cover prospective activation, Fresh/Continue effects, original correlation, replay after request pruning, competing notifications, stale verification, rollback, and accepted-write/lost-confirmation reentry.
  - Validation: `pnpm check`, all 71 tests, and Stripe fixture `generate --check` pass. Independent source and test reviews found no remaining confirmed issue.
  - Limits: native Jazz memory and a read-only Stripe HTTP double; persistence failures are injected. No live Stripe, processor, persistent restart, or existing-store upgrade verification. Reviewers could not rerun checks or verify Git provenance.

- [x] [done] Accept internal [attempt helpers](../packages/stripe/src/webhook/webhookAttempts.ts).
  - Scope: accepted claim/reclaim, finite retry and exhaustion, ownership-checked failures, and fixed sanitized diagnostics. No public queue surface or provider calls.
  - Evidence: [attempt checks](../packages/stripe/test/webhook/webhookAttempts.test.ts) exercise cutoff equality, competition, retained evidence, stale failures, and storage-failure injection.
  - Validation: `pnpm check` and all 46 tests pass. Independent implementation and test reviews found no confirmed issues. Reviewers inspected source; they could not rerun checks or verify Git provenance.
  - Limits: native memory state checks use injected rejection and lost-confirmation errors. No processor, persistent restart, or live Stripe verification. Safe-read retry classification is a trusted caller obligation, not inferred from current consumer errors.

- [x] [done] Define internal [ingress](../packages/stripe/src/webhook/webhook.ingress.ts) and [processor](../packages/stripe/src/setup/stripe.processor.ts) integration contracts.
  - Scope: verify before durable receipt; expose processor startup and fatal failure to setup. Reuse receipt, consumer, and transaction acceptance.
  - Limits: contracts only. No ingress verifier or processor runtime.

- [x] [done] Reject invalid calendar instants in retained request evidence before reconciliation accepts another write.
  - Scope: Customer and Catalog read boundaries; preserve optional fields, existing failure codes, and generated storage definitions.
  - Evidence: disposable probes cover both read boundaries and transactional revalidation. Malformed evidence retains the claim with zero checkpoint writes. Optional fields and storage schemas remain unchanged; discovery still precedes initial decoding.
  - Limits: no live Stripe or persistent Jazz recovery verification. Existing malformed records are rejected, not repaired automatically.
  - Owner: [retained request context](../lat.md/architecture/stripeSchema.md#retained-request-context).
