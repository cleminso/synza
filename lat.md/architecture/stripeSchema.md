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
  - [Saved payment method](#saved-payment-method)
  - [Webhook event](#webhook-event)
  - [Plan version mapping](#plan-version-mapping)
  - [Publication recovery data](#publication-recovery-data)
  - [Lookup and uniqueness constraints](#lookup-and-uniqueness-constraints)
  - [Reference baseline](#reference-baseline)
- [Remaining representation work](#remaining-representation-work)

## Representation status

Keep fixed billing facts in native columns on their existing owners. Use JSON for retained request parameters and other explicitly selected structured values.

| Stored facts | Status and direction |
| --- | --- |
| Saved card details | Selected nullable native columns under [[stripeSchema#Stripe tables#Saved payment method]]. |
| Applied target identity | Native item and Price columns retain the verified pair. |
| Observed item period | Native timestamps retain the exact applied item's period, not unrelated item observations. |
| Prepared source binding | Native facts retain the original action-specific source evidence before provider mutations. |
| Verified operation correlation | Native scope, original invoice, schedule, and source-cancellation bindings under [[stripeSchema#Stripe tables#Subscription linkage]]. Variable request parameters remain in JSON while needed. |
| Webhook recovery | Native identity, scope, and correlation columns; no retained renewal line collection. |
| Terminal resource facts | Native shared receipt keys preserve detachment and completed draft deletion without full historical input. |

This shape adds no tables or observation flags. Serializable acceptance groups related columns. Validate complete or absent groups, ordered periods, and exact conversion to Stripe seconds. Native columns do not enforce these cross-field rules by themselves.

## Stripe tables

Core records own access and accounting. Stripe operation and recovery encoding remains incomplete where stated.

| Working table | Intended responsibility |
| --- | --- |
| `synza_stripe_customer` | Stripe Customer association and profile synchronization. |
| `synza_stripe_subscription` | Subscription and Checkout linkage to operations and local assignments, with supporting evidence. |
| `synza_stripe_invoice` | Basic invoice observations and terminal draft-deletion evidence. |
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

Selected Stripe resource rows share these operational fields. Webhook rows use `receivedAt` instead of `recordedAt`; they retain `updatedAt` and have no `syncedAt`.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `recordedAt` | Timestamp | Synza local creation | First accepted local row creation; inspect when Synza recorded the resource. |
| `updatedAt` | Timestamp | Synza local write | Most recent accepted local write, including processing or recovery changes. |
| `syncedAt` | Timestamp or null | Synza observation acceptance | Last accepted Stripe observation incorporated into a Customer, Subscription, Invoice, PaymentMethod, or Product mapping. Not used on webhook rows. |

The local clock supplies `recordedAt` and `updatedAt` on accepted writes. `recordedAt` is unchanged on updates. Set `syncedAt` only with accepted provider observations; null means no accepted observation is recorded.

Invoice `createdAt` is Stripe's creation time. Local timestamps do not establish event order, access, or current provider state. Catalog context capture remains best-effort.

Do not assume zero amounts, provider statuses, or cancellation settings before verification. [[stripe#Integration scope and API version|Stripe integration]] owns the selected destination scope and API version.

### Retained request context

Customer associations, subscription operations, and version mappings each use one bounded native pending action for unfinished provider work. These fields are not request history.

- A stable request identity identifies one action, not the owning billing operation or Stripe's diagnostic Request ID.
- The native action kind selects routing and fixed parameters. Do not infer it from mutable provider metadata.
- Subscription request execution keeps retry origin, a nullable UUID sender revision, and necessary frozen inputs. Derive verification from native bindings and monotonic progress. Store no pending API/recipe guards, outcome, Product, or Price.
- Customer actions keep phase, scope, a fresh attempt token, stopped state, and explicit cleanup targets where needed. Native association and phase encode creation and deletion results without pending outcome or result columns.
- Catalog keeps pending phase and original Product name. Derive request identity from its claim and phase; accepted mappings retain results.
- Preserve destination, original execution input, and resource identity needed for recovery. Reuse immutable owner bindings instead of copying them into a transport envelope.
- Reconstruct identical retryable subscription parameters from frozen action inputs. Retain the retryable schedule update's source-phase input. Customer profile snapshots and cutoffs are invocation-local. Exclude credentials and client secrets.

Write paths validate complete action groups and action-specific inputs before acceptance. Missing facts remain absent; they do not establish failure or permit retry.

Subscription operations retain the [[stripeExecution#Subscription change coordination|prepared source facts]] separately from transport requests. Derive source operation, item, and Price from the unique accepted source owner. Retain only the invoice, period, boundary, and anchor facts required by the action.

Verified fixed correlation uses native operation columns. Pending Checkout inputs contain request-owned frozen URLs; purchase identity contains no lifetime navigation policy.

[[stripeExecution#Completion and recovery|Completion and recovery]] owns matching, retention, sender-stop proof, and action retirement. Pending fields stay on existing owners; add no request table, history, engine, generic pruner, expiry, or public API.

Checkout creation stores the verified Session identity in `checkoutSessionId`. Removal retains one unfinished target and its DELETE admission barrier. Catalog retains unfinished execution input; accepted native mapping facts replace successful transport context.

[[stripe#Remote execution and local acceptance|Stripe retries]] owns retry eligibility. [[stripeExecution#Completion and recovery#Catalog recovery limits|Catalog recovery limits]] apply to publication.

Declare physical fields directly on their owning schemas. These rules do not establish implemented recovery or persistence across restart.

### Customer association

`synza_stripe_customer` connects the core Customer to Stripe. The host supplies authoritative profile values to the provider-independent core Customer.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `customerId` | Customer reference | Synza relation | Resolve the core billing identity. |
| `stripeCustomerId` | String or null | `Customer.id` | Reuse and resolve the Stripe Customer; null before association completes. |
| `ownedMetadataKeys` | Native string array | Synza accepted metadata ownership | Retain the union of host keys that may exist remotely, including supplied explicit clears. |
| `defaultPaymentMethodId` | String or null | `Customer.invoice_settings.default_payment_method` | Inspect the Customer-level invoice default. |
| `paymentDefaultRevision` | UUID or null | Local accepted default observation | Fence Customer-default provider reads; null supports rows without an accepted default observation. |

Optional provider synchronization sends accepted core profile values to Stripe. Stripe observations do not silently replace those authoritative values.

`ownedMetadataKeys` represents host keys that may remain remotely, not a synchronized-profile cache. [[stripe#Customer lifecycle|Customer synchronization]] owns send, uncertainty, and changed-snapshot rules.

Store no `syncedEmail`, `syncedName`, `syncedMetadata`, or `profileSyncedAt` cache. Store no `pendingSyncEmail`, `pendingSyncName`, `pendingSyncMetadata`, or `pendingRemovedMetadataKeys`. Every explicit synchronization writes the accepted profile.

One pending cleanup action owns its unfinished target. Existing operation links identify owned resources. Successful target closure needs no retained request history. Do not store a separate cleanup inventory, discovery-completed flag, or Subscription-ID discovery pipeline.

Customer phases distinguish creation, synchronization, Checkout expiry, schedule cancellation, DELETE admission, and verified Customer deletion. Each action uses a fresh attempt token and a stopped Boolean. Store no pending first-attempt, API/recipe, outcome, or result columns.

Verified creation binds `stripeCustomerId` atomically with the related action-state acceptance. Keep the creation phase while its sender remains active. Unknown creation requires exact scoped correlation and one exclusive native association.

Synchronization and DELETE derive their target from `stripeCustomerId`; they store no duplicate target. Checkout expiry and schedule cancellation keep their explicit cleanup target. [[stripeExecution#Completion and recovery|Completion and recovery]] owns sending, sender stop, and verification.

The admitted Customer DELETE action retains its existing prerequisite barrier and deletion-verification evidence under [[stripeExecution#Customer removal coordination|Customer removal coordination]].

[[stripe#Customer lifecycle|Customer synchronization]] defines owned metadata updates and clearing. No Customer TestClock ID or frozen-time observation is stored.

### Subscription linkage

`synza_stripe_subscription` links each operation to its captured target and local assignments.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `customerId` | Customer reference | Synza relation | Resolve the intended billing identity. |
| `planVersionId` | Plan-version reference | Synza relation | Capture the exact target, not the current catalog version. |
| `requestedTransition` | `selectPlan` or `resume` | Synza-derived action | Capture selection or same-Plan resume for unchanged-intent reentry; this is not a public resume flag. |
| `requestKey` | String or null | Caller input or Synza generation | Resolve one purchase operation for the same Customer across all Groups; generate once per invocation when omitted by the caller. |
| `requestedPlanId` | String or null | Caller logical Plan selection | Retain the exact requested `planId` for same-key matching without a new Catalog read during terminal replay. |
| `accountId`, `livemode` | Nullable native string and Boolean | Verified Stripe destination | Bind every request step and accepted correlation fact to one immutable operation scope. Both are present or absent. |
| `upgradeRequestId`, `upgradeInvoiceId` | Nullable native strings | Verified original upgrade request and invoice | Bind the original invoice to its request. Both are present or absent; `latest_invoice` is not a substitute. |
| `originalScheduleId` | String or null | Verified original schedule binding | Preserve immutable schedule identity independently of the current observed association. |
| `scheduleCreateRequestId` | String or null | Verified schedule-creation checkpoint | Correlate original creation when applicable. Reusing an existing schedule leaves this absent. Requires `originalScheduleId`. |
| `scheduleUpdateRequestId` | String or null | Verified schedule-update checkpoint | Retain the original verified update request. Requires `originalScheduleId`. |
| `sourceCancellationRequestId` | String or null | Verified source-cancellation checkpoint | Bind confirmed cancellation to the existing prepared source and frozen boundary. Do not write on submission alone. |
| `outcome` | `unresolved`, `scheduled`, `accepted`, `confirmedFailure`, or `closedWithoutActivation` | Synza operation decision | Distinguish pending work, accepted scheduling, replacement, and closure without target activation. Closure does not mean money was never paid. |
| `outcomeRecordedAt` | Timestamp or null | Synza outcome acceptance | Identify the most recent accepted outcome decision. |
| `outcomeReason` | String or null | Synza sanitized explanation | Inspect pending, blocked, or terminal work. |
| `subscriptionId` | String or null | `Subscription.id` | Identify the remote target subscription when known. |
| `subscriptionScheduleId` | String or null | `Subscription.schedule`, or `SubscriptionSchedule.id` from the selected operation | Observe the current schedule association. This mutable observation does not replace `originalScheduleId`. |
| `status` | Stripe Subscription status or null | `Subscription.status` | Record verified provider state, not local access. |
| `cancelAtPeriodEnd` | Boolean or null | `Subscription.cancel_at_period_end` | Record the verified provider cancellation setting; null means not established. |
| `sourceAssignmentId` | Assignment reference or null | Synza relation | Preserve the original assignment for replacement operations. |
| `resultAssignmentId` | Assignment reference or null | Synza relation | Link the accepted resulting assignment when established. |
| `checkoutSessionId` | String or null | `CheckoutSession.id` | Correlate Checkout with the original operation and captured version. |
| `appliedSubscriptionItemId`, `appliedPriceId` | Nullable native strings | Verified Subscription item and Price | Retain the verified pair for the exact target. Both are present or absent. |
| `currentPeriodStartAt`, `currentPeriodEndAt` | Nullable native timestamps | Exact applied item in `Subscription.items.data` | Inspect that item's billing-cycle dates. Both endpoints are present or absent. |
| `preparedSourceInvoiceId` | String or null | First verified source preparation | Retain the original invoice where the action requires it. Derive source operation, item, and Price from the unique accepted source owner. |
| `preparedSourcePeriodStartsAt`, `preparedSourcePeriodEndsAt`, `preparedSourceBillingCycleAnchorAt` | Nullable native timestamps | First verified action-specific source preparation | Retain original period, boundary, or anchor only where the action requires it. Resume does not require an old period. |
| `defaultPaymentMethodId` | String or null | `Subscription.default_payment_method` | Inspect the Subscription-level default. |
| `paymentDefaultRevision` | UUID or null | Local accepted default observation | Fence target Subscription-default reads and operation fanout. |
| `sourceSubscriptionId` | String or null | Source `Subscription.id` | Identify the original provider Subscription independently of the target. |

Use the native row UUID as the internal operation identity. The supplied or Synza-generated `requestKey` resolves that row through Customer-scoped lookup; it is distinct from a retained request-step UUID or Stripe retry key. Several local assignments may share one Stripe Subscription ID; it is not unique here.

Accept the purchase key, requested logical Plan ID, source assignment when present, and exact target together before provider work. Concurrent creation must not accept two operations for the same Customer and key. Terminal replay matches retained identity without a new Catalog read.

[[purchases|Purchases]] owns identity and replay retention. [[billingApi#Return destinations|Return destinations]] owns invocation approval and frozen Checkout URLs. Store no separate purchase-input JSON, saved frontend base, or operation-level return URLs.

Accept [[stripeExecution#Subscription change coordination|source preparation]] before provider mutations. Pruning resolved transport requests must preserve preparation required by continuation or removal.

Resolve exactly one accepted creating source owner using the retained source assignment and Subscription binding. Its immutable applied item and Price supply source identity. Resume aliases are not creating owners. Reject missing or ambiguous owners; do not store duplicate prepared source operation, item, or Price columns.

Pending actions derive target Product and Price from the verified exact-version mapping. Native result bindings and monotonic prerequisite progress establish verification; store no pending outcome. Retire verified, stopped prerequisite inputs atomically with progress. Reentry checks current state or conflicts instead of repeating completed work.

Use one nullable UUID sender revision for subscription actions. Changing sender state changes the revision, which fences acceptance against intervening state changes. Do not replace this fence with a Boolean or retain a sender-stop timestamp.

Commercial and inclusion terms remain on the referenced exact Plan versions.

Accept native verified correlation and its related local checkpoint together. Reject partial scope or upgrade pairs, changed established bindings, and request scopes that disagree with the operation. Every request step uses the same established `accountId` and `livemode`.

`originalScheduleId` is immutable once bound. Creation and update checkpoints refer to that schedule; an absent creation request can mean verified reuse, not missing creation evidence. The update request identifies a verified result, not merely an attempted write.

Reentry with an original schedule binding must not create a replacement when the mutable association clears. Delayed creation correlation gives the exact original creation key priority over later schedule-reuse metadata.

Source-cancellation recovery uses `sourceCancellationRequestId` only after verified checkpoint acceptance. Reuse the existing prepared source and boundary; add no duplicate source-period snapshot. While unresolved, retain the original request and necessary result evidence. Missing JSON does not establish cancellation.

Before the verified cancellation checkpoint exists, fence continuation and acceptance against the exact frozen request ID. Another request's matching cancellation state cannot establish the original result.

[[storage#Purchase admission|Purchase admission]] also checks Customer and logical Plan across keys, versions, and Groups. Resolve assignment versions to logical Plan identity and include scheduled assignments and unresolved operations. Representation and lookup must support this check; an ordinary index does not enforce it.

Retain the recorded terminal business outcome and enough result data to replay it for the key's lifetime. Compacting completed provider requests must preserve this evidence. No permanent raw request history is required. These declarations do not verify replay or the compact representation.

Select the exact applied item before storing its observed period. Do not aggregate unrelated items or take the first item by position. A missing observation does not clear known facts. Reject ambiguous matching items. Observed provider dates do not establish paid coverage.

Validate preparation by action under [[stripeExecution#Subscription change coordination|source preparation]]. Resume can use immutable source-owner identity without a persisted period group. Reject missing required invoice or period facts, invalid ordering, and fractional Stripe seconds. Preserve original bindings.

Accepted operations that share the exact Customer, result assignment, Plan version, and provider Subscription share mutable assignment observations. Accept observed status, cancellation, and item periods atomically across those records. Preserve unobserved fields and keep period endpoints together. Do not propagate facts to scheduled targets or other assignments that share the provider Subscription.

Before provider verification, capture the affected observation facts and accepted-operation membership. Recheck both before acceptance. Changed facts or membership invalidate the prepared observation; database conflict retries must not reuse stale provider evidence. Generic `updatedAt` and `syncedAt` timestamps do not order these facts. Historical settlement does not refresh them.

**Open review:** keep replay records and mutable observations on the same owner? Current ownership and alias-consistency rules remain unchanged. [Stripe execution work](../../todo.md/stripeExecution.md#runtime-integration) owns the review.

Do not store Stripe Subscription `startedAt`, `cancelAt`, `canceledAt`, or `endedAt` inspection columns. Keep core assignment `endedAt`. Provider observations do not replace applied-terms, payment, or source-cancellation verification.

Applied terms and the accepted provider payment outcome remain distinct acceptance requirements:

| Required fact | Purpose |
| --- | --- |
| Applied target terms | Native item and Price identities reuse the owning Customer, Subscription, and immutable version references. They do not copy commercial terms. |
| Required payment and coverage | Correlate the exact paid invoice with scope, Customer, operation, assignment, Subscription, item, target Price, quantity, currency, and service period. |

[[stripe#Payment coverage evidence|Verification]] and [[stripeExecution#Completion and recovery|recovery]] define these facts. Keep bounded operation-owned correlation needed for recovery, not a permanent invoice-line attribution model. Outstanding requests use [[stripeSchema#Stripe tables#Retained request context|retained request context]].

Accepted activation, end, and access coverage belong to the core assignment. Seat quantity, trial policy, a duplicate scheduled-Plan pointer, and an overlapping `canceled` flag are not selected.

### Invoice summary

`synza_stripe_invoice` stores Customer invoice history for local reads.

Signed draft deletion soft-deletes an existing draft without rebuilding its summary. First-seen deletion creates no invoice row. Scoped completed-deletion receipts preserve terminal protection; all invoice writers check them during acceptance.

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
| `observationRevision` | UUID or null | Local accepted projection write | Fence provider reads prepared before another invoice write. Null means no revision has been recorded. |

`amountPaid` can include payments outside Stripe. Do not infer the outstanding amount from `total - amountPaid`. Financial fields alone do not establish exact operation correlation or applied target terms.

An invoice can cover several assignments. Do not add a single assignment reference that implies otherwise. Invoice-level `period_start` and `period_end` are not exact service coverage. [[stripe#Operation identity and correlation|Operation correlation]] and [[stripe#Payment coverage evidence|verified invoice-line periods]] remain separate from invoice observations.

Local reads expose basic invoice facts, not allocations or permanent line attribution. All invoice projection writers check and advance `observationRevision`. `syncedAt` records provider verification, not transaction acceptance.

[[stripe#Subscription operations|Unpaid upgrade closure]] can require payment-allocation reads. These reads do not create a public allocation projection.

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
| `kind` | Processing-kind enum | Synza ingress selection | Select unfinished processing without a JSON envelope. |
| `apiVersion` | String | `Event.api_version` | Preserve the pinned provider snapshot version. |
| `accountId`, `livemode` | String, Boolean | Verified destination | Bind work and terminal evidence to the provider scope. |
| `stripeCustomerId` | String or null | Signed resource identity | Correlate unfinished work; detachment may be ownerless. |
| `paymentMethodId` | String or null | Signed payment-method recovery input | Index terminal detachment independently of processing status or Customer ownership. |
| `invoiceId` | String or null | Signed invoice identity | Select invoice work; retain the key for completed draft deletion. |
| Resource and correlation fields | Nullable native fields | Selected signed facts | Bind Subscription, Checkout, schedule, operation, version, and request identities. |
| `status` | `pending`, `processing`, `processed`, or `blocked` | Stripe integration processing state | Separate durable pending work, active claims, accepted completion, and stopped automatic attempts. |
| `claimId` | String or null | Stripe integration processing ownership | Prevent a superseded worker from committing; absent before claiming. |
| `claimedAt` | Timestamp or null | Stripe integration claim acceptance | Record the current accepted claim time for the execution owner's lease calculation. |
| `attemptCount` | Integer, default `0` | Stripe integration accepted claims | Count accepted initial claims and reclaims, not Stripe SDK retries or redeliveries. |
| `blockedReason` | String or null | Stripe integration classification | Stable machine reason required for `blocked` work; derive blocked diagnostics from this value. |
| `receivedAt` | Timestamp | Synza verified receipt | First verified local receipt recorded for this event; inspect receipt-to-processing delay. |
| `processedAt` | Timestamp or null | Synza successful completion | Successful atomic completion time; null until completion is accepted. |

Processing input belongs to the Stripe integration, not Synza core.

Native fields retain sufficient verified snapshot facts for each [[stripeNotifications#Notifications and reconciliation|selected event]]. Exclude credentials and raw signed bodies. The selected representation has no diagnostic `payload` or enclosing `processingInput`.

The generated app schema owns the stored shape. The Stripe API version remains a separate provider boundary. The fresh-store policy adds no legacy envelope decoder or existing-store migration.

All kinds share receipt identity, claims, retries, and atomic completion. Unfinished work requires complete kind-specific facts. Inapplicable fields are null. Native column types do not replace cross-field validation.

Kind `lifecycle` supports Subscription created, updated, and deleted notifications. The original operation and target select scheduled paid or Free verification, or accepted lifecycle verification. Snapshot identities support current-state verification, not historical reconstruction.

Lifecycle work uses `observePaymentDefault` when the signed Subscription includes default facts. Accept the default projection with applicable business effects and receipt completion. Unfinished duplicate comparison ignores this flag without replacing stored work or claims; worker input fencing remains exact.

Kind `paymentMethod` retains PaymentMethod ID, nullable Customer identity, and signed destination. Derive detachment from event type. Kind `paymentDefault` derives Customer or Subscription selection from event type. Missing Subscription metadata permits observation only; correlated business work keeps its own acceptance gate.

Kind `checkoutCompleted` retains original operation, exact Plan version, metadata request, Checkout Session, Customer, and Subscription identities. Missing correlation blocks processing. Keep signed event `requestKey` distinct from `metadataRequestId`.

Kind `schedule` retains schedule, Customer, Subscription, released-Subscription, and request correlation identities. Do not store notification phases, schedule status, end behavior, or terminal dates. Verify provider configuration and closure against the captured operation. Preserve successor and acceptance checks. Schedule observations do not activate targets.

Kind `invoicePaid` retains correlation to the original invoice and operation, not signed `invoiceLines` or periods. Parent metadata identifies the original operation and exact version. The authoritative item binding comes from retained local applied terms.

See [[stripe#Payment coverage evidence|renewal verification]] and [[stripeNotifications#Notifications and reconciliation|signed admission]] for processing requirements.

Kind `invoice` retains invoice identity and destination, not deleted-draft amounts, memo, URL, or display dates. Completed `invoice.deleted` receipts retain terminal deletion evidence. Pending and blocked receipts do not establish accepted deletion. Deletion creates no financial projection.

An unpaid upgrade can leave its target metadata on later source renewal invoices. For `subscription_cycle` only, resolve the unique accepted creating source owner before verifying source coverage. Use the retained source assignment and Subscription binding, excluding resume aliases. Derive both coverage bounds from the original paid invoice, not current Subscription periods. Renewal neither activates nor closes the upgrade.

Require exactly one creating source owner and its immutable applied item and Price. Duplicate creators return `OUTCOME_UNKNOWN` without billing effects or receipt completion. No duplicate prepared-owner ID is required.

Lifecycle observations with unpaid-upgrade metadata use the same source-owner binding. Verify current source terms before accepting cancellation or termination. Preserve the upgrade outcome and complete the receipt atomically with the source effects. Scheduled-operation dispatch keeps its existing path.

Kind `upgrade` retains Customer, Subscription, invoice, event request, and selected metadata identities. Do not require or store notification lines. Retrieve the identified original invoice and all its lines to verify payment and service periods. Verify applied target terms separately. Resolve applicable Synza work before observation-only completion. Recheck observation-only applicability during acceptance.

Missing selected metadata maps to null. Upgrade metadata preserves observed empty strings; schedule metadata requires nonempty values or null. Do not merge metadata request identity with an event request key. Unused notification metadata is not retained.

A verified original-invoice binding can be accepted with receipt completion while settlement or target application remains pending. Keep the purchase unresolved, preserve access and sender-completion evidence, and emit no lifecycle callback. [[stripeExecution#Processing and recovery decisions|Processing acceptance]] owns the atomic boundary.

For scheduled Free targets, revalidate the original cancellation request and assignment bindings across provider reads. Accepted replay checks original identities without requiring pruned request steps or restoring retired assignments. This is not historical event recovery or general deletion support.

Do not store fixed error text or add a diagnostic field or framework. Derive blocked diagnostics from `blockedReason`. Existing blocked reasons remain readable; current processing emits `evidence_unavailable` or `processing_failed`. `retry_exhausted` marks exhausted attempts. No pending-retry classification, raw error, or stack is retained.

Matching unfinished duplicates preserve the record. Reject conflicting required work, multiple matching rows, and invalid unfinished facts without replacing evidence. Completed duplicates use scoped event identity and completion; they do not compare cleared historical input. Signed ingress validation remains required.

Validate receipt identity and processing state before completed reentry. Do not decode unfinished work for completed rows. Schema generation belongs to the [[setup#Integration configuration and lifecycle#Host-managed generation|owning complete app]].

After provider verification, check completion before comparing unfinished facts. If work is still unfinished, require unchanged facts and current claim ownership before accepting effects.

Write boundaries must enforce the following state rules; column nullability alone does not enforce them:

- `pending` is immediately eligible and has no claim fields.
- `processing` requires `claimId` and `claimedAt`. `attemptCount` is nonnegative.
- `processed` requires atomic acceptance of local effects, `processedAt`, and cleared work-only fields and collections. Retain the method key for detachment and invoice key for draft deletion. No other state has `processedAt`.
- `blocked` requires `blockedReason`. Other states have no blocked reason.
- Claim fields are absent outside `processing`. No state stores `nextAttemptAt`.

[[stripeExecution#Processing and recovery decisions|Stripe execution]] owns claim freshness, lease expiry, state transitions, retry eligibility, and blocked-work retention. These fields represent that policy; they do not define a separate policy.

Diagnostics support inspection, not replay or billing decisions. Exclude credentials, client secrets, raw signed bodies, and unfiltered provider errors. [[authorization#Native data access|Authorization]] denies direct client access.

Retain webhook state without automatic expiry under [[stripeExecution#Processing and recovery decisions|the retention contract]]. Derived diagnostics do not preserve prior failures. Required recovery input remains separate from diagnostic presentation.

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

Keep only pending phase and original Product name on the version mapping under [[stripeExecution#Completion and recovery#Catalog recovery limits|Catalog recovery limits]]. This does not define another table or journal.

| Fact | Content to retain when available |
| --- | --- |
| `pendingPhase` | Product or Price phase. The accepted Product mapping distinguishes Product creation from update. |
| `pendingProductName` | Frozen Product name where the action needs it. |

Derive request identity from `publicationClaim` and Product or Price phase. Reuse accepted mapping IDs and `publicationScope` for target, result, and destination. Store no pending request ID, action kind, result ID, outcome, API/recipe version, retry origin, or sender timestamp.

The invocation retains its original cutoff. Operator-confirmed publisher stop precedes read-only reconciliation. Successful phase acceptance clears its pending fields and retains the verified native mapping.

### Lookup and uniqueness constraints

Lookup paths follow the selected reads and correlation requirements. An ordinary lookup does not imply uniqueness.

- Customer association: resolve by core Customer or non-null Stripe Customer ID, within the configured integration scope. Follow [[storage#Customer identifiers|Customer uniqueness acceptance]].
- Product mapping: resolve one mapping per exact Plan version; look up shared Product work by logical Plan. Product and Price IDs are not unique across version mappings.
- Subscription linkage: resolve by operation UUID, Checkout Session, and provider Subscription or schedule ID. Provider Subscription lookups can return several operation or assignment links.
- Invoice history: identify by unique Stripe Invoice ID; list by Customer and Stripe creation time.
- Saved methods: identify the saved association by Stripe PaymentMethod ID; list current associations by Customer, excluding verified detachments.
- Terminal method evidence: query shared receipts by `(paymentMethodId, type)` and validate native destination facts. Processing status does not remove terminal evidence.
- Terminal invoice evidence: query scoped completed `invoice.deleted` receipts by invoice identity during every projection acceptance. Pending and blocked deletion receipts are not terminal.
- Webhook delivery: enforce unique Stripe Event identity and claim ownership through accepted transaction reads and writes. Event type, processing state, and timestamps support diagnostic inspection.
- Webhook discovery: query immediate `pending` work through `(status, receivedAt)`. Query `processing` claims with `claimedAt <= now - leaseDuration` separately through `(status, claimedAt)`. Order pending batches by `receivedAt` and reclaim batches by `claimedAt`, then native row ID. Discovery does not grant ownership; recheck eligibility in the claiming transaction.

The discovery indexes are declared. Query cost, history reconstruction, collection persistence, and production recovery remain unverified. A bounded result limit does not prove bounded database work.

Verify immediate pending discovery, equal-time batches, inclusive lease-cutoff equality, null claim timestamps, and exclusion of blocked or processed records and unexpired claims. Null cases follow [[stripeSchema#Stripe tables#Webhook event|state rules]]; this adds no repair policy. Inspect actual query work under [[schema#Representation status#Accounting query validation|query validation]].

### Reference baseline

Stripe defines provider field semantics. Synza contracts require exact assignment correlation, verified acceptance, and safe uncertain-outcome handling.

- Stripe objects: [Customer](https://docs.stripe.com/api/customers/object), [Subscription](https://docs.stripe.com/api/subscriptions/object), [Checkout Session](https://docs.stripe.com/api/checkout/sessions/object), [Invoice](https://docs.stripe.com/api/invoices/object), [InvoicePayment](https://docs.stripe.com/api/invoice-payment/object), [PaymentMethod](https://docs.stripe.com/api/payment_methods/object), [Product](https://docs.stripe.com/api/products/object), and [Price](https://docs.stripe.com/api/prices/object).
- [Stripe webhooks](https://docs.stripe.com/webhooks) define delivery behavior, not local assignment acceptance.

## Remaining representation work

[Stripe execution work](../../todo.md/stripeExecution.md) tracks remaining representation, provider-read, and recovery verification.

Use [[setupCustomer|Customer setup]], [[reportUsage|Usage reporting]], and [[selectPlan|Plan selection]] to identify reads and writes. [[storage|Storage]] owns atomic acceptance; [[stripeExecution|Stripe execution]] owns provider coordination and recovery.
