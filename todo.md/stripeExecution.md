# Stripe execution implementation

Complete durable webhook processing and recovery for selected Stripe operations. Domain owners decide billing consequences.

## Contents

- [Remote-mutation recovery](#remote-mutation-recovery)
- [Runtime integration](#runtime-integration)
- [Verification](#verification)

## Remote-mutation recovery

Recover retained paid mutations without activating disabled Customers.

The [approved stored-state audit](subscriptions.md#transition-implementation) owns the cross-package outcome, evidence, and validation limits. Pending actions and webhook work use inline columns under [Stripe schema](../lat.md/architecture/stripeSchema.md). Earlier completion entries describe their original representations.

- [x] [done] Simplify recovery state and validate the approved local paths.
  - Contracts: [completion and recovery](../lat.md/architecture/stripeExecution.md#completion-and-recovery), [source preparation](../lat.md/architecture/stripeExecution.md#subscription-change-coordination), and [native fields](../lat.md/architecture/stripeSchema.md#retained-request-context).
  - Outcome: owning schemas replace duplicate action declarations and derivable request state under [native fields](../lat.md/architecture/stripeSchema.md#retained-request-context).
  - Subscription outcome: native bindings, prerequisite progress, derived source identity, and sender revisions replace redundant recovery state under [Subscription linkage](../lat.md/architecture/stripeSchema.md#subscription-linkage). Retry inputs and acceptance fences remain; reentry preserves later intent.
  - Reader outcome: native facts replace wire-body decoding and unused wrappers and scans without weakening acceptance fences.
  - Queue outcome: [immediate pending discovery](../lat.md/architecture/stripeSchema.md#lookup-and-uniqueness-constraints) replaces delayed processing retries. Lease, attempt budget, failure blocking, and read-only discovery recovery remain.
  - Schema outcome: unused Customer TestClock and Stripe Subscription inspection fields are removed from both fresh-store baselines under [Stripe schema](../lat.md/architecture/stripeSchema.md). Core assignment `endedAt` remains.
  - Integration outcome: [billing compatibility](../packages/synza/src/setup/billingCompatibility.ts) decodes Text-array defaults before exact comparison, so native generated defaults retain their meaning.
  - Evidence: [native request readers](../packages/stripe/test/subscription/acceptedRequestEvidence.test.ts), [discovery](../packages/stripe/test/webhook/discovery.test.ts), [attempts](../packages/stripe/test/webhook/attempts.test.ts), and [configured startup](../packages/stripe/test/setup/creation.test.ts).
  - Dependencies: [Customers](customers.md), [Catalog](catalog.md), and [Subscriptions](subscriptions.md) own their operation-specific outcomes.
  - Limits: local validation uses native Jazz and Stripe doubles, not live Stripe. Incompatible-upgrade recovery, abrupt crash recovery, and existing-store migration remain unverified or excluded. No automatic sender takeover, new public recovery API, framework, dependency, or table.

- [x] [done] Replace retained transport arrays with bounded native pending actions.
  - Superseding work: the completed recovery-state simplification above owns the replacement of duplicated declarations, persisted guards/outcomes, sender timestamps, and completed-step wire retention.
  - Contracts: [Completion and recovery](../lat.md/architecture/stripeExecution.md#completion-and-recovery) and [Stripe verification](../lat.md/interfaces/stripe.md#subscription-operations).
  - Outcome: existing owners use at most one pending action. Stopped, verified prerequisites retire before dependent mutations.
  - Verification: card configuration, schedule terms, and source cancellation can accept matching owned state without proving Synza caused it. Sender safety and current local intent remain required.
  - Superseded: synchronization metadata is removed by the [recovery-state simplification above](#remote-mutation-recovery). `stripe.payloads.ts` remains removed; card validation belongs to payment methods.
  - Action inputs: paid transitions accept native intent. One owner-specific recipe builds request parameters. Schedule reentry reuses its frozen source phase without recapture.
  - Upgrade recovery: paid acceptance retains verified action inputs until the original sender stops. Sender completion then clears the action without changing accepted access.
  - Integration: Checkout, paid transitions, notifications, Customer cleanup, and Catalog recovery use native pending-action fields. Generated baselines match the schema. CLI generation supports native string arrays.
  - Evidence: [native purchase actions](../packages/stripe/test/subscription/nativeAction.test.ts), [sender ownership](../packages/stripe/test/subscription/senderOwnership.test.ts), [upgrade invoice correlation](../packages/stripe/test/subscription/upgradePending.test.ts), [owned schedule state](../packages/stripe/test/subscription/scheduleState.test.ts), [Customer synchronization](../packages/stripe/test/customer/portal.test.ts), and [DELETE admission](../packages/stripe/test/customer/removalAdmission.test.ts) use native Jazz with Stripe transport doubles.
  - Limits: local evidence only. Live Stripe and recovery after abrupt process termination remain unverified. Automatic sender takeover, a new request table, and legacy data conversion are excluded.

- [x] [done] Promote verified operation correlation to native columns and remove unneeded transport JSON.
  - Superseding representation: the native-action item above replaces the request-body representation described here. Correlation guarantees and evidence limits still apply.
  - Contracts: [Completion and recovery](../lat.md/architecture/stripeExecution.md#completion-and-recovery) and [request context](../lat.md/architecture/stripeSchema.md#retained-request-context).
  - Outcome: accepted readers use the [native operation groups](../lat.md/architecture/stripeSchema.md#subscription-linkage). Verified correlation and checkpoints are atomic; all steps share immutable account/mode scope. Writers, readers, and fresh-store baselines use the same representation. `requestedPlanId` is unchanged.
  - Outcome: original invoice and schedule bindings do not follow mutable observations. Bound schedule reentry creates no replacement; delayed creation uses its exact original key. Unresolved cancellation fences the frozen request ID before accepting native verified correlation.
  - Superseded: completed-step wire retention is replaced by progress in the [simplification above](#remote-mutation-recovery); unresolved inputs and sender safety remain.
  - Evidence: [native correlation](../packages/stripe/test/subscription/nativeCorrelation.test.ts), [accepted request evidence](../packages/stripe/test/subscription/acceptedRequestEvidence.test.ts), and [sender ownership](../packages/stripe/test/subscription/senderOwnership.test.ts) cover native Jazz state with Stripe transport doubles.
  - Sender safety: check proof before current-state-only reads and again at acceptance. Causal execution can waive a redundant verification gate, not active-sender retention. Missing JSON or a result binding alone proves no stop.
  - Limits: local evidence only. Live-provider, crash-loss, remote-authority, and existing-store migration guarantees remain unverified or outside scope. No permanent compact accepted transport JSON, new table, single-slot record, engine, generic pruner, history, expiry, or new API.
  - Related work: [Customers](customers.md) owns DELETE admission and removal; [Subscriptions](subscriptions.md) owns retained purchase identity and Checkout URL behavior.

- [ ] [ready] Verify retained-request recovery after the approved redesign.
  - Contracts: [retained request context](../lat.md/architecture/stripeSchema.md#retained-request-context) and [completion and recovery](../lat.md/architecture/stripeExecution.md#completion-and-recovery).
  - Complete when: affected runtime checks verify request identity, recovery, and safe blocking under these contracts.
  - Recovery review: the approved [action-specific rules](../lat.md/architecture/stripeExecution.md#completion-and-recovery) replace the resend-limit question. Verify safe cross-call retry, blocked unknown creation, current-profile convergence, and unchanged sender-stop boundaries.
  - Evidence: [native request readers](../packages/stripe/test/subscription/acceptedRequestEvidence.test.ts), [Customer synchronization](../packages/stripe/src/customer/syncStripeCustomer.command.ts), [removal recovery](../packages/stripe/src/customer/removeStripeCustomer.command.ts), and [paid removal checks](../packages/stripe/test/customer/paidRemoval.test.ts).
  - Outcome: storage and callers use the [retained request model](../lat.md/architecture/stripeSchema.md#retained-request-context).
  - Evidence: [Checkout creation](../packages/stripe/test/checkout/creation.test.ts), [cleanup progress](../packages/stripe/test/customer/cleanupProgress.test.ts), and [Catalog publication](../packages/stripe/test/catalog/publication.test.ts) cover request identity and recovery facts.
  - Limits: the native-correlation slice above has local evidence; broader recovery validation remains incomplete. Live-provider behavior is unverified. The [fresh-store baseline policy](../lat.md/architecture/schema.md#embedded-json-encoding) applies.

- [x] [superseded] Review the former billing evidence candidates.
  - Replacement: the [approved redesign](billingEvidence/design.md) selects provider-authoritative paid outcomes, basic invoices, and prepared source binding.

- [ ] [ready] Verify the [billing evidence redesign](billingEvidence/design.md).
  - Scope: [payment evidence](../lat.md/interfaces/stripe.md#payment-coverage-evidence), [financial reads](../lat.md/interfaces/billingReads.md#financial-reads), and [source preparation](../lat.md/architecture/stripeExecution.md#subscription-change-coordination).
  - Outcome: payment-outcome verification, basic invoice reads, prepared source binding, and generated baselines are implemented.
  - Representation: source preparation, applied item and Price, and exact-item periods use [native columns](../lat.md/architecture/stripeSchema.md#representation-status). [Fact validation](../packages/stripe/src/subscription/subscriptionFacts.ts) checks complete groups and exact Stripe seconds.
  - Complete when: callers use exact paid-invoice correlation and applied terms without funding reconstruction; basic invoice reads exclude allocations; first verified preparation persists before every provider mutation and cannot retarget after renewal.
  - Evidence: [prepared-source checks](../packages/stripe/test/subscription/preparedSource.test.ts) use native Jazz with read-only Stripe doubles for binding, renewal, competing preparation, and failed persistence. [Payment-outcome checks](../packages/stripe/test/subscription/upgradeEvidence.test.ts) cover accepted paid outcomes and rejected correlation.
  - Limits: end-to-end purchase, removal, crash recovery, configured-host, and CLI acceptance remain unverified. Local preparation checks do not establish these guarantees. Fresh-store baseline only; migration, legacy compatibility, and live-provider verification are outside scope.

- [x] [done] Recover interrupted resume, paid scheduling, and paid-to-Free during Customer removal.
  - Outcome: [removal coordination](../packages/stripe/src/customer/removeStripeCustomer.command.ts) validates stopped requests, retains cleanup inventory, and recovers original schedule creation read-only. Existing Checkout and upgrade cleanup remain supported. Missing proof keeps removal blocked.
  - Reuse: ordinary continuation and removal share schedule-creation lookup and [prepared source binding](../lat.md/architecture/stripeExecution.md#subscription-change-coordination). The redesign item above owns remaining acceptance.
  - Evidence: [paid removal checks](../packages/stripe/test/customer/paidRemoval.test.ts) cover grouped and ungrouped resume, interrupted scheduling, creation-checkpoint recovery, late resources, terminal cleanup, and removal after source renewal and termination.
  - Limits: native Jazz and Stripe HTTP doubles. Unfinished senders and unknown creation remain blocked. Live Stripe and separate-process recovery remain unverified.
  - Superseding work: [Customer cleanup](customers.md) owns the replacement of inventory and discovery flags with retained cleanup steps and the durable DELETE barrier, with its local evidence and limits.

## Runtime integration

Configured startup connects the scoped runtime. Setup owns remaining host-integration verification.

- [x] [superseded] Investigate replay-record and mutable-observation ownership.
  - Owner: [Subscription linkage](../lat.md/architecture/stripeSchema.md#subscription-linkage).
  - Decision: core owns purchase replay; the unique creating Stripe owner holds mutable observations with fresh revisions. Resume aliases read that owner.
  - Replacement: the [approved audit](subscriptions.md#transition-implementation) owns implementation, removal integration, and validation. Prior alias-consistency evidence describes the replaced representation.

- [x] [done] Reduce retained request and webhook facts; verify renewal from the original paid invoice.
  - Contracts: [request context](../lat.md/architecture/stripeSchema.md#retained-request-context), [webhook state](../lat.md/architecture/stripeSchema.md#webhook-event), [renewal verification](../lat.md/interfaces/stripe.md#payment-coverage-evidence), and [signed admission](../lat.md/interfaces/stripeNotifications.md#notifications-and-reconciliation).
  - Outcome: retained requests omit observation timestamps. Webhook rows keep one first-receipt timestamp and no fixed error text or signed renewal lines. Verified-result context, resource identity, sender proof, and processing state remain intact.
  - Outcome: [renewal verification](../packages/stripe/src/subscription/evidence.provider.ts) selects one non-proration Subscription/item/Price candidate from the original paid invoice before validating quantity and periods. [Acceptance](../packages/stripe/src/subscription/reconciliation.service.ts) preserves prepared source boundaries, continuity, local bindings, and transaction fences. Checkout and scheduled activation keep their applied-period checks.
  - Evidence: [renewal checks](../packages/stripe/test/subscription/invoicePaidRenewal.test.ts), [signed multi-line processing](../packages/stripe/test/invoice/notification.test.ts), [receipt checks](../packages/stripe/test/webhook/receipt.test.ts), [attempt checks](../packages/stripe/test/webhook/attempts.test.ts), and [retained Customer recovery](../packages/stripe/test/customer/portal.test.ts) use regenerated native baselines.
  - Supersedes: the retained collection outcome under [native receipts](#runtime-integration) and fixed diagnostic storage under [attempt helpers](#verification). Their prior evidence describes the former representation, not acceptance of this change.
  - Limits: native Jazz memory and clean SQLite reopen with Stripe HTTP doubles. Live Stripe, abrupt crash durability, remote acceptance, and existing-store migration remain unverified or outside scope.

- [x] [done] Reconcile original upgrade and schedule outcomes without notification terms.
  - Scope: [notification purpose](../lat.md/interfaces/stripeNotifications.md#notifications-and-reconciliation) and [retained work](../lat.md/architecture/stripeSchema.md#webhook-event).
  - Outcome: upgrade and schedule work omits historical term collections and schedule-state copies. Original resource/request/metadata correlation and independent provider verification remain effective.
  - Evidence: [signed upgrade verification](../packages/stripe/test/subscription/upgradePurchase.test.ts), [metadata-only invoice recovery](../packages/stripe/test/subscription/upgradePending.test.ts), [schedule outcomes and successor fencing](../packages/stripe/test/subscription/scheduleNotification.test.ts), and [restart recovery](../packages/stripe/test/subscription/upgradeRestart.test.ts) use the reduced generated schema.
  - Limits: native Jazz memory and clean SQLite reopen with Stripe HTTP doubles. Live-provider and crash-loss behavior remain unverified.
  - Exclusions: no new correlation restriction, snapshot mechanism, expiry, requeue, or operator-recovery interface. The fresh-store baseline policy applies.

- [x] [done] Use native webhook facts and compact completed receipts.
  - Scope: [receipt acceptance and retention](../lat.md/architecture/stripeExecution.md#processing-and-recovery-decisions), [native representation](../lat.md/architecture/stripeSchema.md#webhook-event), and [terminal resource protection](../lat.md/interfaces/stripeNotifications.md#notifications-and-reconciliation).
  - Outcome: unfinished work uses native facts and required collections. Reentry for completed receipts requires no historical input. Compaction retains terminal method and completed invoice-deletion keys. First-seen draft deletion creates no financial projection.
  - Evidence: [receipt and validation checks](../packages/stripe/test/webhook/receipt.test.ts), [signed ingress and reopen](../packages/stripe/test/invoice/notification.test.ts), and [competing acceptance and rollback](../packages/stripe/test/invoice/refresh.test.ts). Consumers, invoice writers, and generated baselines use the same native representation.
  - Limits: native Jazz memory and SQLite stores with provider HTTP doubles. Existing-store migration, live Stripe, crash-loss durability, physical erasure, and receipt expiry are unverified or outside scope.
  - Superseding work: [retained-fact reduction](#runtime-integration) removes renewal collections and duplicate receipt timestamps; this entry preserves evidence for the former representation.

- [x] [done] Keep exact-assignment observations consistent across accepted operation aliases.
  - Outcome: [observation storage](../packages/stripe/src/subscription/observation.storage.ts) maintains exact-assignment observations under [Subscription linkage](../lat.md/architecture/stripeSchema.md#subscription-linkage).
  - Evidence: [observation checks](../packages/stripe/test/subscription/observation.test.ts) and [local-read checks](../packages/stripe/test/subscription/localRead.test.ts).
  - Limits: native Jazz with transport and acceptance-fault doubles. Existing divergent observations are not repaired. Live-provider and separate-process behavior remain unverified.
  - Exclusions: schema and request-history changes, timestamp ordering, and provider calls during reads.

- Managed storage and supplied-Jazz startup use the same [scoped runtime](../packages/stripe/src/setup/stripe.runtime.ts). [Setup](setup.md) owns native compatibility, remaining validation, and implemented [shutdown wiring](setup.md).

- [x] [done] Recover read-only discovery failures inside the running processor.
  - Outcome: [discovery](../packages/stripe/src/webhook/discoverWebhookWork.ts) retains native read errors for [processor recovery](../packages/stripe/src/setup/stripe.processor.ts). Startup remains finite; running probes continue with capped backoff and sanitized escalation. Complete scans restore lifecycle admission under the [recovery contract](../lat.md/architecture/stripeExecution.md#processing-and-recovery-decisions). [App events](../lat.md/interfaces/appEvents.md#registration-and-payload) documents startup-safe ID-only callbacks.
  - Evidence: [processor checks](../packages/stripe/test/setup/processor.test.ts) and [runtime checks](../packages/synza/test/setup/runtime.test.ts) cover startup exhaustion, running recovery beyond five failures, unavailable handlers, backoff reset, partial scans, prompt stop, and unchanged claims after uncertain persistence.
  - Limits: native errors do not prove transience. Recovery never repeats uncertain writes or provider mutations. Claim, input, persistence, and defect failures outside this read-only boundary remain terminal.

## Verification

Keep unverified deployment and compatibility guarantees visible.

- [ ] [ready] Verify remaining event recovery inputs and live-provider behavior after their implementations exist. Live integrations require approval.
- [ ] [ready] Verify remaining remote-outcome recovery and cleanup paths with competing claims, reordered deliveries, interrupted acceptance, and retained blocked evidence.

Complete when: admitted work remains recoverable after restart, selected events produce accepted local effects, and uncertain outcomes do not authorize unsafe repeated remote work. Eventual completion is not promised.

Owners: [Stripe execution](../lat.md/architecture/stripeExecution.md), [Notifications](../lat.md/interfaces/stripeNotifications.md), [Remote acceptance](../lat.md/interfaces/stripe.md#remote-execution-and-local-acceptance), [Stripe schema](../lat.md/architecture/stripeSchema.md), [Transaction acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance).

Dependencies: [Setup](setup.md) owns lifecycle admission; [Subscriptions](subscriptions.md) and [Customers](customers.md) own business operations; [Billing API](billingApi.md) owns financial read interfaces.

Exclusions: [Catalog](catalog.md) owns publication, Product coordination, and Catalog recovery. Reuse common request machinery without duplicating those tasks. Host callbacks remain best-effort.

- [x] [done] Synchronize saved methods and Customer and Subscription payment defaults.
  - Superseding scope: the [approved audit](subscriptions.md#transition-implementation) retains saved methods but removes all payment-default projection and queued default-only work. This entry records the former behavior, not validation of its replacement.
  - Evidence: [method checks](../packages/stripe/test/payment-method/observation.test.ts), [signed ingress and SQLite recovery](../packages/stripe/test/payment-method/notification.test.ts), and [joint lifecycle acceptance](../packages/stripe/test/subscription/scheduledPaid.test.ts).
  - Limits: native Jazz memory and SQLite with Stripe HTTP doubles; fresh-store fixture only. Existing-store envelope migration and live Stripe remain unverified. Excludes public financial reads, payment mutations, and initial inventory backfill.

- [x] [done] Accept [invoice observations](../lat.md/interfaces/stripeNotifications.md#notifications-and-reconciliation) without granting access.
  - Evidence: [reader checks](../packages/stripe/test/invoice/observation.test.ts), [projection checks](../packages/stripe/test/invoice/projection.test.ts), [refresh recovery](../packages/stripe/test/invoice/refresh.test.ts), [signed ingress and restart](../packages/stripe/test/invoice/notification.test.ts), and [upgrade applicability](../packages/stripe/test/invoice/upgradeApplicability.test.ts).
  - Limits: native Jazz memory and SQLite with Stripe HTTP doubles. The generated fixture uses a fresh-store baseline, not an existing-store upgrade path. No live Stripe verification. Saved payment methods and public financial-read APIs are excluded.

- [x] [done] Process signed upgrade notifications ([consumer](../packages/stripe/src/subscription/consumeUpgradeNotification.ts)) and retain removal recovery.
  - Evidence: [upgrade checks](../packages/stripe/test/subscription/upgradePurchase.test.ts), [pending-correlation checks](../packages/stripe/test/subscription/upgradePending.test.ts), [ingress checks](../packages/stripe/test/webhook/ingress.test.ts), and [restart check](../packages/stripe/test/subscription/upgradeRestart.test.ts).
  - Limits: fresh test baseline only; no existing-store migration or live Stripe verification. Missing original-invoice correlation remains unknown under [upgrade recovery](../lat.md/interfaces/stripe.md#subscription-operations).

- [x] [done] Process signed Checkout completion and continue retained removal cleanup without activating disabled Customers.
  - Evidence: [consumer](../packages/stripe/src/checkout/consumeCompletedNotification.ts), [Checkout checks](../packages/stripe/test/checkout/completionNotification.test.ts), [ingress checks](../packages/stripe/test/webhook/ingress.test.ts).
  - Limits: Jazz/SQLite with Stripe HTTP doubles; fresh fixture only. Existing-store upgrades and live Stripe remain unverified.

Implemented: internal [receipt](../packages/stripe/src/webhook/receiveEvent.ts) and [consumer](../packages/stripe/src/subscription/consumeLifecycleNotification.ts) for lifecycle updates and paid/Free scheduled activation, using stored input and accepted claims.

Retained [receipt checks](../packages/stripe/test/webhook/receipt.test.ts) cover duplicate-state preservation and conflicting input. [Claim checks](../packages/stripe/test/subscription/lifecycleOwnership.test.ts) reject tokens replaced by accepted reclaim before provider calls, callbacks, or billing changes. These use native Jazz memory and generated tables; transport and callbacks are doubles. [Paid scheduled checks](../packages/stripe/test/subscription/scheduledPaid.test.ts) cover activation, original correlation, retained-request fencing, and atomic rollback.

- [x] [done] Process Subscription lifecycle and schedule notifications.
  - Evidence: [lifecycle checks](../packages/stripe/test/subscription/scheduledFree.test.ts), [schedule checks](../packages/stripe/test/subscription/scheduleNotification.test.ts), and [runtime checks](../packages/stripe/test/setup/billingLifecycle.test.ts) cover routing, verified closure, atomic completion, and SQLite restart.
  - Limits: Stripe HTTP doubles and a fresh fixture baseline only; no store-upgrade or live-provider verification. The completed [Subscription closure redesign](subscriptions.md#transition-implementation) owns removal of the former newer-invoice retirement veto, with its local evidence and limits.

- [x] [done] Connect signed renewal notifications to automatic scoped processing.
  - Evidence: [signed ingress](../packages/stripe/src/webhook/webhook.ingress.ts) accepts supported `invoice.paid` snapshots before acknowledgment. [Indexed discovery](../packages/stripe/src/webhook/discoverWebhookWork.ts), the [processor](../packages/stripe/src/setup/stripe.processor.ts), and [scoped assembly](../packages/stripe/src/setup/stripe.runtime.ts) process receipts without manual dispatch. The [invoice consumer](../packages/stripe/src/webhook/consumeInvoicePaid.ts) accepts verified coverage, Allowances, invoice evidence, and webhook completion atomically.

Focused evidence: [assembled runtime checks](../packages/stripe/test/setup/billingLifecycle.test.ts) cover signed delivery, duplicate receipt, SQLite close/reopen before dispatch, fatal discovery failure, cooperative disposal during active verification, and preservation of supplied storage. [Invoice checks](../packages/stripe/test/subscription/invoicePaidRenewal.test.ts) cover historical attribution, reordered settlement, ownership/input fencing, rollback, and uncertain-completion replay. Provider HTTP uses a read-only double.

Limits: historical store upgrades and live Stripe remain unverified. [Setup](setup.md) owns managed-storage compatibility and implemented shutdown wiring. Its synthetic additive migration check does not establish historical billing-data upgrades.

- [x] [done] Process signed `customer.subscription.updated` through existing lifecycle handling.
  - Evidence: [ingress checks](../packages/stripe/test/webhook/ingress.test.ts) and [paid lifecycle checks](../packages/stripe/test/subscription/scheduledPaid.test.ts) cover receipt, activation, SQLite restart, and stale-metadata rejection.
  - Limits: Jazz/SQLite with Stripe HTTP doubles; no live Stripe or existing-store upgrade verification.

- [x] [done] Cover paid activation and processor reentry after uncertain completion.
  - Evidence: [paid scheduled checks](../packages/stripe/test/subscription/scheduledPaid.test.ts) verify exact target, operation, invoice, and Allowance ownership, retained-request changes during verification, and rollback at completion. [Assembled checks](../packages/stripe/test/setup/billingLifecycle.test.ts) preserve the original unresolved claim, then recover the same event after lease expiry without manual dispatch.
  - Limits: native Jazz and read-only Stripe HTTP doubles. The unknown-verdict fixture rolls back acceptance; it does not simulate an actual network loss. No live Stripe verification.

- [x] [done] Connect durable notifications to scheduled-Free reconciliation.
  - Scope: preserve lifecycle processing, bind the original cancellation request, and accept activation, Allowance effects, and webhook completion atomically. No new scheduler or processor runtime.
  - Evidence: [scheduled-Free checks](../packages/stripe/test/subscription/scheduledFree.test.ts) cover prospective activation, Fresh/Continue effects, original correlation, replay after request pruning, competing notifications, stale verification, rollback, and accepted-write/lost-confirmation reentry.
  - Limits: native Jazz memory and a read-only Stripe HTTP double; persistence failures are injected. No live Stripe, processor, persistent restart, or existing-store upgrade verification.

- [x] [done] Accept internal [attempt helpers](../packages/stripe/src/webhook/attempts.ts).
  - Scope: accepted claim/reclaim, finite retry and exhaustion, ownership-checked failures, and fixed sanitized diagnostics. No public queue surface or provider calls.
  - Evidence: [attempt checks](../packages/stripe/test/webhook/attempts.test.ts) exercise cutoff equality, competition, retained evidence, stale failures, and storage-failure injection.
  - Limits: native memory state checks use injected rejection and lost-confirmation errors. No processor, persistent restart, or live Stripe verification. Safe-read retry classification is a trusted caller obligation, not inferred from current consumer errors.
  - Superseding work: [retained-fact reduction](#runtime-integration) derives diagnostics from current state instead of storing fixed text; the prior evidence does not validate this change.

- [x] [done] Reject invalid calendar instants in retained request evidence before reconciliation accepts another write.
  - Scope: Customer and Catalog read boundaries; preserve optional fields, existing failure codes, and generated storage definitions.
  - Evidence: disposable probes cover both read boundaries and transactional revalidation. Malformed evidence retains the claim with zero checkpoint writes. Optional fields and storage schemas remain unchanged; discovery still precedes initial decoding.
  - Limits: no live Stripe or persistent Jazz recovery verification. Existing malformed records are rejected, not repaired automatically.
  - Owner: [retained request context](../lat.md/architecture/stripeSchema.md#retained-request-context).
