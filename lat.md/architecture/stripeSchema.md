# Stripe schema

This view describes Stripe tables, fields, relationships, and recovery evidence. Working names and incomplete field lists are not an implemented schema.

Use [[schema#Writing rules|schema authoring guidance]], [[schema#Representation status#Embedded JSON encoding|shared JSON encoding]], and [[schema#Quantity fields|shared quantity rules]]. [[storage#Billing state|Storage]] owns billing state and atomic acceptance.

## Table of contents

Read the governing contracts before selecting fields or indexes.

- [Representation status](#representation-status)
- [Stripe tables](#stripe-tables)
  - [Shared representation](#shared-representation)
  - [Retained request context](#retained-request-context)
  - [Customer association](#customer-association)
  - [Subscription linkage](#subscription-linkage)
  - [Invoice summary](#invoice-summary)
  - [Invoice payment summaries](#invoice-payment-summaries)
  - [Saved payment method](#saved-payment-method)
  - [Webhook event](#webhook-event)
  - [Plan version mapping](#plan-version-mapping)
  - [Publication recovery data](#publication-recovery-data)
  - [Lookup and uniqueness constraints](#lookup-and-uniqueness-constraints)
  - [Reference baseline](#reference-baseline)
- [Remaining representation work](#remaining-representation-work)

## Representation status

Keep owner-local values in the existing tables. Native columns describe fixed card details; validated JSON groups related provider snapshots under the [[schema#Representation status|shared representation direction]].

| Stored facts | Status and direction |
| --- | --- |
| Saved card details | Selected nullable native columns under [[stripeSchema#Stripe tables#Saved payment method]]. |
| Subscription item periods | Nullable JSON on the Stripe operation groups the observed item periods. |
| Invoice-owned payment summaries | Nullable JSON on the invoice keeps each accepted payment projection with its owner. |

This shape adds no tables or observation flags. Keeping related values together simplifies ownership and atomic writes; collection growth remains subject to [[schema#Representation status#Accounting query validation|query validation]].

## Stripe tables

Core records own access and accounting. Stripe operation and recovery encoding remains incomplete where stated.

| Working table | Intended responsibility |
| --- | --- |
| `synza_stripe_customer` | Stripe Customer association and profile synchronization. |
| `synza_stripe_subscription` | Subscription and Checkout linkage to operations and local assignments, with supporting evidence. |
| `synza_stripe_invoice` | Invoice records and invoice-owned payment summaries. |
| `synza_stripe_payment_method` | Payment-method associations and details. |
| `synza_stripe_webhook_event` | Event processing and delivery deduplication. |
| `synza_stripe_product` | Exact-version Product and Price mappings, with publication recovery facts. |
| `synza_stripe_catalog_deployment` | Provisional coordination resource; not selected by the current agreement. |

These resources cover recurring billing and its financial records.

### Shared representation

Every row has a native Jazz UUID. References below use internal row identities, not public Customer IDs. A nullable field has no assumed value before its fact is established.

Use camelCase aliases with official Stripe paths in the Source column. Object prefixes identify source types, not JSON properties.

Mark local relations, checkpoints, processing state, and projections as Synza values. Normalize expandable Stripe references to IDs. Native `id` is a Jazz UUID; `stripeCustomerId` identifies the remote Customer.

Operation and recovery facts are local state. [[stripeSchema#Stripe tables#Retained request context|Retained requests]] selects request encoding; other incomplete representations are identified below.

Money is an exact integer in the currency's minor unit, not a floating-point value. Use the [[schema#Quantity fields|agreed integer representation]].

Selected Stripe resource rows share these operational fields:

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `recordedAt` | Timestamp | Synza local creation | First accepted local row creation; inspect when Synza recorded the resource. |
| `updatedAt` | Timestamp | Synza local write | Most recent accepted local write, including processing or recovery changes. |
| `syncedAt` | Timestamp or null | Synza observation acceptance | Last accepted Stripe observation incorporated into a Customer, Subscription, Invoice, PaymentMethod, or Product mapping. Not used on webhook rows. |

The local clock supplies `recordedAt` and `updatedAt` on accepted writes. `recordedAt` is unchanged on updates. Set `syncedAt` only with accepted provider observations; null means no accepted observation is recorded.

Invoice `createdAt` is Stripe's creation time. Local timestamps do not establish event order, access, or current provider state. Catalog context capture remains best-effort.

Do not assume zero amounts, provider statuses, or cancellation settings before verification. [[stripe#Integration scope and API version|Stripe integration]] owns the selected destination scope and API version.

### Retained request context

Customer associations, subscription operations, and version mappings each use one nullable typed JSON `retainedRequests` array for recovery-needed requests, not permanent history.

- A stable `requestId` identifies one request step, not the owning billing operation or Stripe's diagnostic Request ID.
- Each entry groups available destination, method, route, original key, API version, target, parameters, attempt origin, and known result. No separate parameter map is selected.
- Encode attempt and observation instants as canonical UTC ISO strings. Outcomes are `unresolved`, `verifiedResult`, or `confirmedFailure`.
- Preserve original Stripe wire parameter types and values. Exclude credentials and client secrets. Keep monetary verification evidence in dedicated exact [[schema#Quantity fields|quantity fields]], not arbitrary retained request parameters.

Grouping removes the need to keep a separate parameter map aligned with request entries. Write paths must validate entry shape, timestamps, and parameter values before acceptance. Missing facts remain absent; they do not establish failure or permit retry.

Upgrade requests retain `upgradeContext` separately from Stripe wire parameters. It freezes the selected source operation and invoice, original billing period, and numeric billing anchor. Existing operation and assignment links supply source identities. `targetResourceId` is the Subscription; `observedResourceId` is the original upgrade invoice. Later `latest_invoice` observations do not replace that binding.

[[stripeExecution#Completion and recovery|Completion and recovery]] owns matching, retention, and accepted updates. [[stripe#Remote execution and local acceptance|Stripe retries]] owns retry eligibility. [[stripeExecution#Completion and recovery#Catalog recovery limits|Catalog recovery limits]] remain unchanged.

The declarations select a representation. They do not establish implemented capture, retry, reconciliation, or persistence across restart.

### Customer association

`synza_stripe_customer` connects the core Customer to Stripe. The host supplies authoritative profile values to the provider-independent core Customer.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `customerId` | Customer reference | Synza relation | Resolve the core billing identity. |
| `stripeCustomerId` | String or null | `Customer.id` | Reuse and resolve the Stripe Customer; null before association completes. |
| `syncedEmail` | String or null | Synza outbound checkpoint targeting `Customer.email` | Last email value confirmed by successful outbound profile synchronization. |
| `syncedName` | String or null | Synza outbound checkpoint targeting `Customer.name` | Last name value confirmed by successful outbound profile synchronization. |
| `syncedMetadata` | String map or null | Synza outbound checkpoint targeting `Customer.metadata` | Last owned metadata values confirmed by successful outbound profile synchronization. |
| `profileSyncedAt` | Timestamp or null | Synza synchronization acceptance | Identify an established outbound profile checkpoint and skip unchanged synchronization work. |
| `removalCleanup` | JSON or null | Stripe discovery and retained operation links | Store Checkout Session, schedule, and Subscription IDs and whether discovery completed. |
| `defaultPaymentMethodId` | String or null | `Customer.invoice_settings.default_payment_method` | Inspect the Customer-level invoice default. |
| `paymentDefaultRevision` | UUID or null | Local accepted default observation | Fence Customer-default provider reads; null supports rows without an accepted default observation. |
| `testClockId` | String or null | `Customer.test_clock` | Associated Stripe TestClock ID when testing uses a clock. |
| `frozenTime` | Timestamp or null | `TestClock.frozen_time` | Inspect the last observed simulated provider time. |

Optional provider synchronization sends accepted core profile values to Stripe. Stripe observations do not silently replace those authoritative values.

`syncedEmail`, `syncedName`, and `syncedMetadata` are outbound checkpoints, not current Stripe observations. A null `profileSyncedAt` means no confirmed checkpoint; confirmed values may include cleared fields.

Advance checkpoints only after confirmed provider success. For uncertain requests, preserve the previous checkpoint, original request identity, and frozen parameters until reconciliation.

Keep confirmed cleanup results in `retainedRequests`, not `removalCleanup`. Accept newly discovered Subscription IDs with the evidence that found them. Retain this inventory through remote Customer deletion so recovery need not rediscover deleted resources.

Discovery excludes unrelated expired Checkout Sessions, terminal schedules, and terminal Subscriptions from new cleanup work. Keep completed Checkout Sessions for purchase reconciliation. Preserve all operation-linked and previously retained IDs, including terminal resources.

[[stripe#Customer lifecycle|Customer synchronization]] defines owned metadata updates and clearing. Checkpoints do not detect later provider-side edits. TestClock fields apply only to testing.

### Subscription linkage

`synza_stripe_subscription` links each operation to its captured target and local assignments.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `customerId` | Customer reference | Synza relation | Resolve the intended billing identity. |
| `planVersionId` | Plan-version reference | Synza relation | Capture the exact target, not the current catalog version. |
| `requestedTransition` | `selectPlan` or `resume` | Synza-derived action | Capture selection or same-Plan resume for unchanged-intent reentry; this is not a public resume flag. |
| `requestKey` | String or null | Caller input or Synza generation | Resolve one purchase operation for the same Customer across all Groups; generate once per invocation when omitted by the caller. |
| `capturedIntent` | Captured intent or null | Synza capture of caller purchase input | Retain the exact supplied `planId`, the approved frontend base when supplied, and absolute `successUrl` and `cancelUrl` destinations for reentry. |
| `outcome` | `unresolved`, `scheduled`, `accepted`, `confirmedFailure`, or `terminalUnpaid` | Synza operation decision | Distinguish pending work, accepted scheduling, replacement, and terminal results. Scheduling does not grant target access. |
| `outcomeRecordedAt` | Timestamp or null | Synza outcome acceptance | Identify the most recent accepted outcome decision. |
| `outcomeReason` | String or null | Synza sanitized explanation | Inspect pending, blocked, or terminal work. |
| `subscriptionId` | String or null | `Subscription.id` | Identify the remote target subscription when known. |
| `subscriptionScheduleId` | String or null | `Subscription.schedule`, or `SubscriptionSchedule.id` from the selected operation | Manage a schedule when the selected operation uses one. |
| `status` | Stripe Subscription status or null | `Subscription.status` | Record verified provider state, not local access. |
| `cancelAtPeriodEnd` | Boolean or null | `Subscription.cancel_at_period_end` | Record the verified provider cancellation setting; null means not established. |
| `sourceAssignmentId` | Assignment reference or null | Synza relation | Preserve the original assignment for replacement operations. |
| `resultAssignmentId` | Assignment reference or null | Synza relation | Link the accepted resulting assignment when established. |
| `checkoutSessionId` | String or null | `CheckoutSession.id` | Correlate Checkout with the original operation and captured version. |
| `startedAt` | Timestamp or null | `Subscription.start_date` | Inspect provider billing history, including backdating. |
| `cancelAt` | Timestamp or null | `Subscription.cancel_at` | Inspect a scheduled provider cancellation instant. |
| `canceledAt` | Timestamp or null | `Subscription.canceled_at` | Inspect cancellation history, not local assignment end. |
| `endedAt` | Timestamp or null | `Subscription.ended_at` | Inspect provider termination separately from accepted local end. |
| `itemPeriods` | Typed item-period collection or null | Synza projection of `Subscription.items.data` | Inspect provider billing-cycle dates. |
| `appliedTerms` | Typed matching facts or null | Verified Subscription item and Price | Retain the item ID and Price ID for the operation's exact target. Not settlement or access coverage. |
| `defaultPaymentMethodId` | String or null | `Subscription.default_payment_method` | Inspect the Subscription-level default. |
| `paymentDefaultRevision` | UUID or null | Local accepted default observation | Fence target Subscription-default reads and operation fanout. |
| `sourceSubscriptionId` | String or null | Source `Subscription.id` | Identify the original provider Subscription independently of the target. |
| `sourceCancelAtPeriodEnd` | Boolean or null | Source `Subscription.cancel_at_period_end` | Retain the verified source cancellation setting; absence is not false. |
| `sourceCancelAt` | Timestamp or null | Source `Subscription.cancel_at` | Inspect the observed source cancellation boundary. |
| `sourceCancellationObservedAt` | Timestamp or null | Synza source-observation acceptance | Identify when source-cancellation evidence was accepted. |
| `sourceCancellationRequestId` | UUID or null | Synza retained request identity | Correlate the source cancellation with its retained request when available. |

Use the native row UUID as the internal operation identity. The supplied or Synza-generated `requestKey` resolves that row through Customer-scoped lookup; it is distinct from a retained request-step UUID or Stripe retry key. Several local assignments may share one Stripe Subscription ID; it is not unique here.

Accept the purchase key binding, captured intent, source assignment when present, and exact target together before provider work. Concurrent creation must not accept two operations for the same Customer and key. Reentry reads this binding before resolving relative return paths or selecting any new source or target. [[purchases|Purchases]] owns intent matching and terminal replay retention; [[billingApi#Return destinations|Return destinations]] owns base capture, destination matching, and current-policy authorization.

Commercial and inclusion terms remain on the referenced exact Plan versions.

[[storage#Purchase admission|Purchase admission]] also checks Customer and logical Plan across keys, versions, and Groups. Resolve assignment versions to logical Plan identity and include scheduled assignments and unresolved operations. Representation and lookup must support this check; an ordinary index does not enforce it.

Retain the recorded terminal business outcome and enough result data to replay it for the key's lifetime. Pruning a completed provider request step must not remove this evidence. This does not require permanent raw provider-request history. The native schema declares captured intent and operation outcomes; declaration alone does not verify replay.

Each `itemPeriods` entry maps fields from one corresponding Stripe item:

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `subscriptionItemId` | String | `SubscriptionItem.id` | Identify the observed billing item. |
| `periodStartAt` | Canonical UTC string | `SubscriptionItem.current_period_start` | Inspect that item's billing-period start. |
| `periodEndAt` | Canonical UTC string | `SubscriptionItem.current_period_end` | Inspect that item's billing-period end. |

Keep item periods distinct; they are not one paid-coverage period.

Accepted operations that share the exact Customer, result assignment, Plan version, and provider Subscription share mutable assignment observations. Accept observed status, cancellation, and item periods atomically across those records. Preserve unobserved fields and keep period endpoints together. Do not propagate facts to scheduled targets or other assignments that share the provider Subscription.

Before provider verification, capture the affected observation facts and accepted-operation membership. Recheck both before acceptance. Changed facts or membership invalidate the prepared observation; database conflict retries must not reuse stale provider evidence. Generic `updatedAt` and `syncedAt` timestamps do not order these facts. Historical settlement does not refresh them.

Provider dates are inspection data. In particular, `canceled_at` can identify a cancellation update request rather than the eventual termination instant. They do not replace applied-terms, payment, or source-cancellation verification.

Applied terms and qualifying settlement remain distinct acceptance requirements:

| Required fact | Purpose |
| --- | --- |
| Applied target terms | `appliedTerms` reuses the owning Customer, Subscription, and immutable version references. It does not copy commercial terms. |
| Required payment and coverage | Correlate qualifying settlement with invoice lines, operation, assignment, and service period. |

[[stripe#Payment coverage evidence|Verification]] and [[stripeExecution#Completion and recovery|recovery]] define these facts. Detailed settlement storage awaits a recovery consumer. Outstanding requests use [[stripeSchema#Stripe tables#Retained request context|retained request context]].

Accepted activation, end, and access coverage belong to the core assignment. Seat quantity, trial policy, a duplicate scheduled-Plan pointer, and an overlapping `canceled` flag are not selected.

### Invoice summary

`synza_stripe_invoice` stores Customer invoice history for local reads.

Signed draft deletion uses native Jazz soft deletion. Invoice projection guards include deleted rows and retain their summaries; later observations cannot restore them.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `customerId` | Customer reference | Synza relation resolved using `Invoice.customer` | List this Customer's invoices. |
| `invoiceId` | String | `Invoice.id` | Identify, reconcile, and update the invoice. |
| `number` | String or null | `Invoice.number` | Display the human-readable invoice reference. |
| `description` | String or null | `Invoice.description` | Display the invoice memo. |
| `hostedUrl` | String or null | `Invoice.hosted_invoice_url` | Navigate to Stripe's hosted invoice page. Null before the URL is available. |
| `createdAt` | Timestamp | `Invoice.created` | Order history by Stripe creation time. |
| `periodStartAt` | Timestamp | `Invoice.period_start` | Display the invoice's item-association window. |
| `periodEndAt` | Timestamp | `Invoice.period_end` | Display the invoice's item-association window. |
| `status` | Stripe Invoice status or null | `Invoice.status` | Display draft, open, paid, uncollectible, or void state. |
| `currency` | String | `Invoice.currency` | Interpret monetary values. |
| `total` | Minor-unit integer | `Invoice.total` | Display the invoice total. |
| `amountPaid` | Minor-unit integer | `Invoice.amount_paid` | Display the amount credited as paid. |
| `amountRemaining` | Minor-unit integer | `Invoice.amount_remaining` | Display the outstanding amount. |
| `paymentSummaries` | Invoice-owned collection of typed entries | Synza projection of `Invoice.payments.data` and the paginated InvoicePayment list | Local inspection of invoice payment allocations; entry fields are defined below. |
| `lineEvidence` | Typed line collection or null | Verified Invoice lines and Synza attribution | Link each line to its operation, assignment, Subscription, item, Price, exact service period, and proration classification. |
| `observationRevision` | UUID or null | Local accepted projection write | Fence provider reads prepared before another invoice write. Null means no revision has been recorded. |

`amountPaid` can include payments outside Stripe and is not sufficient proof of qualifying payment. Do not infer the outstanding amount from `total - amountPaid`.

An invoice can cover several assignments. Do not add a single assignment reference that implies otherwise. Retain line-level operation, assignment, and service-period correlation. Invoice-level `period_start` and `period_end` are not exact service coverage.

Accept line attribution and payment summaries with activation. `syncedAt` records provider verification, not transaction acceptance. Line correlation is not retained settlement proof.

### Invoice payment summaries

The invoice owns payment summaries for local inspection.

No separate `synza_stripe_payment` table is selected. Store the complete accepted summary in typed JSON on the invoice, preserving null versus observed empty.

Each entry describes one Stripe InvoicePayment allocation:

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `invoicePaymentId` | String | `InvoicePayment.id` | Identify and deduplicate the allocation. |
| `paymentType` | Stripe payment-kind enum | `InvoicePayment.payment.type` | Interpret the underlying payment reference. |
| `paymentId` | String | `InvoicePayment.payment.payment_intent`, `InvoicePayment.payment.charge`, or `InvoicePayment.payment.payment_record`, selected by `InvoicePayment.payment.type` | Identify the underlying payment for inspection and verification. |
| `status` | `open`, `paid`, or `canceled` | `InvoicePayment.status` | Track allocation settlement. |
| `amountPaid` | Decimal integer string or null | `InvoicePayment.amount_paid` | Exact minor units allocated to this invoice, null until paid. Decode to `bigint` for verification and server results. |

Persist only `open`, `paid`, or `canceled` for `status`. The Effect Schema validates the JSON entry's scalar status; no separate summary table is selected.

Use the invoice currency. An invoice can have several allocations, and a payment can fund several invoices. `paymentId` is not unique; the payment's total received amount cannot replace its allocated amount.

An unrefreshed collection does not mean no payments.

[[stripeNotifications#Notifications and reconciliation|Notification rules]] own refresh, pagination, reconciliation, and protection against stale observations.

Local reads show the last accepted projection. Payment verification, original-operation correlation, and accepted assignment coverage remain separate; refresh and verification may call Stripe.

Observation refreshes preserve accepted `lineEvidence`. Verified writers also check ownership and `observationRevision`.

The summary covers invoice allocations, not payment-wide refunds, disputes, or independent payment management.

Verify supported payment-source variants against the selected Stripe API version.

### Saved payment method

`synza_stripe_payment_method` supports saved-method summaries from Jazz without a Stripe call. Attachment and removal facts update the Customer association, not a local assignment.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `customerId` | Customer reference | Synza relation resolved using `PaymentMethod.customer` | List the Customer's saved methods. |
| `paymentMethodId` | String | `PaymentMethod.id` | Identify, update, or remove the saved association. |
| `type` | String | `PaymentMethod.type` | Identify the payment-method category. |
| `cardBrand` | String or null | `PaymentMethod.card.brand` | Display the card brand. |
| `cardLast4` | String or null | `PaymentMethod.card.last4` | Identify the saved card. |
| `cardExpMonth` | Integer or null | `PaymentMethod.card.exp_month` | Display the expiry month. |
| `cardExpYear` | Integer or null | `PaymentMethod.card.exp_year` | Display the expiry year. |
| `detachedAt` | Timestamp or null | Synza observation of verified detachment | Exclude a detached association from the saved-method list without losing its reference. |
| `observationRevision` | UUID or null | Local accepted method observation | Fence method reads prepared before a competing write. |

The four card fields are present together or null together; non-card methods have nulls. Validate with `CardSummarySchema` before writes because column nullability cannot enforce the group. No other type-specific summary is selected.

Defaults belong to the Customer or Subscription. An invoice can override either default, so these IDs do not necessarily identify the method used for a payment. [[stripeNotifications#Notifications and reconciliation|Selected notifications]] refresh Customer invoice payment defaults and Subscription payment defaults.

Set `detachedAt` only from verified detachment facts. Accepted detachment is terminal; later deliveries must not clear it. It marks the association, not Customer deletion. [[customers#Removal|Customer removal]] governs deletion and history.

Shared receipts retain ownerless terminal evidence under [[stripeNotifications#Notifications and reconciliation|notification acceptance rules]].

### Webhook event

`synza_stripe_webhook_event` stores event identities, scheduling, claims, and diagnostics. Execution follows [[stripeExecution#Processing and recovery decisions|processing]] and [[stripeNotifications#Notifications and reconciliation|delivery rules]].

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `eventId` | String | `Event.id` | Unique delivery-processing identity. |
| `type` | String | `Event.type` | Identify the notification during inspection and failure diagnosis. |
| `paymentMethodId` | String or null | Signed payment-method recovery input | Index terminal detachment independently of processing status or Customer ownership. |
| `processingInput` | Versioned JSON or null | Verified snapshot identities, trusted destination, and required recovery facts | Recovery envelope for every supported event. Separate from diagnostics. |
| `payload` | Typed normalized event payload or null | Synza normalization of `Event.data.object` and derived actions | Inspect the facts and actions handled for the event, subject to diagnostic redaction and retention. |
| `status` | `pending`, `processing`, `processed`, or `blocked` | Stripe integration processing state | Separate durable pending work, active claims, accepted completion, and stopped automatic attempts. |
| `nextAttemptAt` | Timestamp or null | Stripe integration scheduling | Earliest eligible pending attempt; null outside `pending`. |
| `claimId` | String or null | Stripe integration processing ownership | Prevent a superseded worker from committing; absent before claiming. |
| `claimedAt` | Timestamp or null | Stripe integration claim acceptance | Record the current accepted claim time for the execution owner's lease calculation. |
| `attemptCount` | Integer, default `0` | Stripe integration accepted claims | Count accepted initial claims and reclaims, not Stripe SDK retries or redeliveries. |
| `blockedReason` | String or null | Stripe integration classification | Stable machine reason required for `blocked` work; separate from diagnostic text. |
| `receivedAt` | Timestamp | Synza verified receipt | First verified local receipt recorded for this event; inspect receipt-to-processing delay. |
| `processedAt` | Timestamp or null | Synza successful completion | Successful atomic completion time; null until completion is accepted. |
| `error` | String or null | Synza processing failure | Sanitized diagnostic from the latest failed processing attempt. |

Processing input belongs to the Stripe integration, not Synza core.

Processing envelopes retain sufficient verified snapshot facts for each [[stripeNotifications#Notifications and reconciliation|selected event]], separate from diagnostic `payload`. Exclude credentials and raw signed bodies.

Version `1` stores `{ version: 1, kind, webhookIdentities }` with kind-specific recovery facts. Each kind defines its resource and operation correlation.

All kinds use `processingInput` and share receipt identity, claims, retries, and atomic completion. Missing or invalid input cannot authorize processing.

Kind `lifecycle` supports Subscription created, updated, and deleted notifications. The original operation and target select scheduled paid or Free verification, or accepted lifecycle verification. Snapshot identities support current-state verification, not historical reconstruction.

New lifecycle inputs use `observePaymentDefault` when the signed Subscription includes default facts. Accept the default projection with applicable business effects and receipt completion. Older inputs remain valid without this flag. Duplicate receipt comparison permits this additive flag without replacing stored work or claims; worker input fencing remains exact.

Kind `paymentMethod` retains PaymentMethod ID, detachment, nullable Customer identity, and signed destination. Its indexed receipt identity must match the envelope. Kind `paymentDefault` selects Customer or Subscription default observation using provider identities without inventing business correlation. Missing Subscription metadata permits observation only; existing correlated business work keeps its own acceptance gate.

Kind `checkoutCompleted` retains original operation, exact Plan version, request, Checkout Session, Customer, Subscription, API version, and destination identities. Missing correlation blocks processing. See [[stripeExecution#Processing and recovery decisions]].

Kind `schedule` retains Schedule, Customer, and Subscription identities, request correlation, phase terms, and terminal dates for the selected schedule events. Schedule observations do not activate targets. [[subscriptions#External schedule closure|Verified closure]] owns target retirement.

Kind `invoicePaid` adds `invoiceId` and item lines with `subscriptionItemId`, `periodStartsAt`, and `periodEndsAt` in Stripe seconds. The current renewal consumer requires one item line. Invoice parent metadata supplies the original operation and exact version. These facts select historical coverage verification; they do not establish settlement. Renewal coverage requires a complete line snapshot; paginated historical coverage remains unsupported.

Kind `invoice` retains the invoice ID and signed destination. InvoicePayment snapshots may omit the Customer; resolve it through a guarded invoice read. Signed draft deletion also retains required invoice summary fields because a later provider read cannot recover them. This envelope supplies observations, not assignment or settlement evidence.

Incomplete upgrade-shaped snapshots retain `possibleUpgrade` correlation. An applicable or uncertain Synza upgrade remains blocked without historical line evidence. Recheck observation-only applicability during acceptance.

An unpaid upgrade can leave its target metadata on later source renewal invoices. For `subscription_cycle` only, resolve the exact retained source owner before verifying source coverage. Use frozen upgrade context when present; preparation-only recovery requires one accepted assignment-creating owner, excluding resume aliases. Preserve observed metadata separately from line attribution. Renewal neither activates nor closes the upgrade.

Lifecycle observations with unpaid-upgrade metadata use the same source-owner binding. Verify current source terms before accepting cancellation or termination. Preserve the upgrade outcome and complete the receipt atomically with the source effects. Scheduled-operation dispatch keeps its existing path.

Kind `upgrade` retains Customer and Subscription identities, the observed invoice, signed request key, selected Synza metadata, and signed item and proration-period facts. It covers pending-update applied/expired events and upgrade-specific invoice created, updated, finalized, paid, payment-failed, voided, and marked-uncollectible events. Receipt facts select the retained original request; provider reads still establish settlement and applied terms.

A verified original-invoice binding can be accepted with receipt completion while settlement or target application remains pending. Keep the purchase unresolved, preserve access and sender-completion evidence, and emit no lifecycle callback. [[stripeExecution#Processing and recovery decisions|Processing acceptance]] owns the atomic boundary.

For scheduled Free targets, revalidate the original cancellation request and assignment bindings across provider reads. Accepted replay checks original identities without requiring pruned request steps or restoring retired assignments. This is not historical event recovery or general deletion support.

Attempt helpers write fixed sanitized diagnostics. Blocked reasons are `evidence_unavailable`, `outcome_unknown`, `processing_failed`, and `retry_exhausted`. A safe pending retry records the fixed `transient_read_failure` diagnostic without a blocked reason. No raw error or stack is retained.

Matching duplicate receipts preserve the record. Reject conflicting content, multiple matching rows, missing input, unknown versions, and extra fields without replacing stored evidence.

Validate input for `processed` rows too; rejection does not revoke completion or select an HTTP response. Never rebuild input from diagnostic `payload`. Schema generation belongs to the [[setup#Integration configuration and lifecycle#Host-managed generation|owning complete app]].

After provider verification, require stored input to remain unchanged before effects or completion replay. Verify current claim ownership before writing effects and completion.

Write boundaries must enforce the following state rules; column nullability alone does not enforce them:

- `pending` requires `nextAttemptAt` and no claim fields. It represents both initial work and eligible retries.
- `processing` requires `claimId` and `claimedAt`, with no `nextAttemptAt`. `attemptCount` is nonnegative; a newly accepted claim has no previous error.
- `processed` requires atomic acceptance of local effects and `processedAt`. No other state has `processedAt`.
- `blocked` requires `blockedReason`. Other states have no blocked reason.
- Claim fields are absent outside `processing`. `processed` and `blocked` also have no `nextAttemptAt`.

[[stripeExecution#Processing and recovery decisions|Stripe execution]] owns claim freshness, lease expiry, state transitions, retry eligibility, and blocked-work retention. These fields represent that policy; they do not define a separate policy.

Diagnostics support inspection, not replay or billing decisions. An optional diagnostic description may be stored. Exclude credentials, client secrets, raw signed bodies, and unfiltered provider errors. [[authorization#Native data access|Authorization]] denies direct client access.

Retain diagnostics with webhook records without automatic expiry under [[stripeExecution#Processing and recovery decisions|the retention contract]]. Diagnostics outside the attempt helpers remain implementation work; no custom filtering framework is selected. Required recovery input stays separate from optional diagnostics.

### Plan version mapping

Keep publication mapping and recovery in the planned `synza_stripe_product` version record. No additional Product-binding record is selected.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `id` | Native Jazz UUID | Native Jazz row identity | System-provided row identity, not `Product.id` or `Price.id`. |
| `planId` | String | Synza catalog | Logical Plan ID for shared Product lookup. |
| `planVersionId` | UUID reference | Synza relation | Exact core Plan version. |
| `stripeProductId` | String or null | `Product.id` | Confirmed Product association, retained even if Price work fails. |
| `stripePriceId` | String or null | `Price.id` | Confirmed Price association for that version. |
| `publicationClaim` | UUID or null | Synza coordination | Non-expiring ownership token. Claim admission checks all versions of the logical Plan. |
| `publicationScope` | String or null | Verified Stripe account and mode | Prevent a different destination from reusing or changing the mapping. |

Commercial terms, including resolved [[catalog#Tax treatment|tax treatment]], remain in the core Plan version. Readiness can derive from the [[stripe#Catalog publication|accepted verified mapping]].

Retain matching facts that cannot be reconstructed from core terms. A complete duplicate billing-terms snapshot is not required.

The host configures the destination under [[stripe#Integration scope and API version|Stripe integration]]. Each version mapping retains its verified account and mode scope to reject cross-destination reuse.

### Publication recovery data

Use [[stripeSchema#Stripe tables#Retained request context|retained request context]] on the owning version mapping under [[stripeExecution#Completion and recovery#Catalog recovery limits|catalog recovery limits]]. This does not define another table or journal.

| Fact | Content to retain when available |
| --- | --- |
| Request identity | Original key, operation kind or route, and target Product ID for updates. |
| Frozen request | Original Stripe parameters and API version. Retain mutable values that cannot be reconstructed from the exact core version. |
| Destination | The integration scope used by the request, not API credentials. |
| Retry-window origin | Earliest possible original attempt; restart does not reset it. |
| Known outcome | Verified result, confirmed failure, or unresolved execution, with supporting facts. |
| Observed resource IDs | IDs obtained during the attempt, distinct from a complete accepted mapping. |

### Lookup and uniqueness constraints

Lookup paths follow the selected reads and correlation requirements. An ordinary lookup does not imply uniqueness.

- Customer association: resolve by core Customer or non-null Stripe Customer ID, within the configured integration scope. Follow [[storage#Customer identifiers|Customer uniqueness acceptance]].
- Product mapping: resolve one mapping per exact Plan version; look up shared Product work by logical Plan. Product and Price IDs are not unique across version mappings.
- Subscription linkage: resolve by operation UUID, Checkout Session, and provider Subscription or schedule ID. Provider Subscription lookups can return several operation or assignment links.
- Invoice history: identify by unique Stripe Invoice ID; list by Customer and Stripe creation time.
- Invoice payment summaries: resolve through the owning invoice and identify entries by Stripe InvoicePayment ID. Underlying payment IDs are not unique. No independent payment lookup or synchronization resource is selected.
- Saved methods: identify the saved association by Stripe PaymentMethod ID; list current associations by Customer, excluding verified detachments.
- Terminal method evidence: query shared receipts by `(paymentMethodId, type)` and validate their signed recovery facts. Processing status does not remove terminal evidence.
- Webhook delivery: enforce unique Stripe Event identity and claim ownership through accepted transaction reads and writes. Event type, processing state, and timestamps support diagnostic inspection.
- Webhook discovery: query `pending` work with `nextAttemptAt` at or before the cutoff through `(status, nextAttemptAt)`. Query `processing` claims with `claimedAt <= now - leaseDuration` separately through `(status, claimedAt)`. Order pending batches by `nextAttemptAt` and reclaim batches by `claimedAt`, then native row ID. Discovery does not grant ownership; recheck eligibility in the claiming transaction.

The discovery indexes are declared. Query cost, history reconstruction, collection persistence, and production recovery remain unverified. A bounded result limit does not prove bounded database work.

Verify inclusive cutoff equality, equal-time batches, null scheduling and claim timestamps, and exclusion of future pending work, blocked or processed records, and unexpired claims. Null cases follow the existing [[stripeSchema#Stripe tables#Webhook event|state rules]]; this adds no repair policy. Inspect actual query work under [[schema#Representation status#Accounting query validation|query validation]].

### Reference baseline

Stripe defines provider field semantics. Synza contracts require exact assignment correlation, verified acceptance, and safe uncertain-outcome handling.

- Stripe objects: [Customer](https://docs.stripe.com/api/customers/object), [Subscription](https://docs.stripe.com/api/subscriptions/object), [Checkout Session](https://docs.stripe.com/api/checkout/sessions/object), [Invoice](https://docs.stripe.com/api/invoices/object), [InvoicePayment](https://docs.stripe.com/api/invoice-payment/object), [PaymentMethod](https://docs.stripe.com/api/payment_methods/object), [Product](https://docs.stripe.com/api/products/object), and [Price](https://docs.stripe.com/api/prices/object).
- [Stripe webhooks](https://docs.stripe.com/webhooks) define delivery behavior, not local assignment acceptance.

## Remaining representation work

Verify lifecycle consumers of typed verification, line-level correlation, operation intent, and outcomes.

Align declared source-cancellation fields with existing retained-request evidence. Typed retained requests are implemented; capture and recovery require operation-specific verification.

Select API-version-specific payment variants and implement lookup and uniqueness constraints.

[Stripe execution work](../../todo.md/stripeExecution.md) tracks remaining observation implementation and verification.

Use [[setupCustomer|Customer setup]], [[reportUsage|Usage reporting]], and [[selectPlan|Plan selection]] to identify reads and writes. [[storage|Storage]] owns atomic acceptance; [[stripeExecution|Stripe execution]] owns provider coordination and recovery.
