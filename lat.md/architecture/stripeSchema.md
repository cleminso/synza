# Stripe schema

This view records Stripe representation and recovery evidence. Physical fields and residual implementation do not establish approved behavior or verified support.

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

The field inventory describes existing representation and retained design choices. It is not a new schema target or proof that each field remains necessary. [[schema#Writing rules|Host-readable schema rules]] govern representation.

See [[subscriptions#Plan selection|selection rules]], [[purchases#Identity and captured intent|captured timing]], and [[stripe#Subscription operations|Stripe subscription operations]] for the behavior these fields support.

| Stored facts | Status and direction |
| --- | --- |
| Saved card details | Selected nullable native columns under [[stripeSchema#Stripe tables#Saved payment method]]. |
| Applied target identity | Retain the verified item. Derive the expected Price from the exact version's verified scoped mapping. |
| Observed item period | Native timestamps retain the exact applied item's period, not unrelated item observations. |
| Prepared source binding | Native facts retain the original action-specific source evidence before provider mutations. |
| Verified operation correlation | Association-derived scope plus native original invoice, schedule, and source-cancellation bindings under [[stripeSchema#Stripe tables#Subscription linkage]]. Variable request parameters remain in JSON while needed. |
| Webhook recovery | Inline identity, scope, kind, correlation, and terminal resource keys; no retained renewal line collection. |
| Terminal resource facts | Native shared receipt keys preserve detachment and completed draft deletion without full historical input. |

These facts do not establish a field-retention or removal plan. Core purchase persistence owns purchase facts. Serializable acceptance groups related fields. Preserve complete groups, ordered periods, and exact Stripe seconds. No storage redesign or migration is selected here.

## Stripe tables

Core records own purchase identity, access, and accounting. Stripe records retain provider-specific execution and recovery facts.

| Working table | Intended responsibility |
| --- | --- |
| `synza_stripe_customer` | Stripe Customer association and profile synchronization. |
| `synza_stripe_subscription` | Provider extension of one core purchase, with Checkout linkage and supporting evidence. |
| `synza_stripe_invoice` | Basic invoice observations and terminal draft-deletion evidence. |
| `synza_stripe_payment_method` | Payment-method associations and details. |
| `synza_stripe_webhook_event` | Event processing and delivery deduplication. |
| `synza_stripe_product` | Exact-version Product and Price mappings, with publication recovery facts. |
| `synza_stripe_catalog_deployment` | Provisional coordination resource; not selected by the current agreement. |

These resources cover recurring billing and its financial records. The inventory is not a fixed column-count acceptance target. Common ownership, sender safety, provenance, payment evidence, and variable schedule-phase invariants still apply.

### Shared representation

Every row has a native Jazz UUID. References below use internal row identities, not public Customer IDs. A nullable field has no assumed value before its fact is established.

Use camelCase aliases with official Stripe paths in the Source column. Object prefixes identify source types, not JSON properties.

Mark local relations, checkpoints, processing state, and projections as Synza values. Normalize expandable Stripe references to IDs. Native `id` is a Jazz UUID; `stripeCustomerId` identifies the remote Customer.

Operation and recovery facts are local state. [[stripeSchema#Stripe tables#Retained request context|Retained requests]] selects request encoding; other incomplete representations are identified below.

Money is an exact integer in the currency's minor unit, not a floating-point value. Use the [[schema#Quantity fields|agreed integer representation]].

Store no generic `recordedAt`, `updatedAt`, or `syncedAt`. Keep invoice `createdAt`, webhook receipt and claim times, required periods, retry origins, and other business or recovery instants. Timestamps do not replace observation revisions. Catalog context capture remains best-effort.

Do not assume zero amounts, provider statuses, or cancellation settings before verification. [[stripe#Integration scope and API version|Stripe integration]] owns the selected destination scope and API version.

### Retained request context

Customer associations, subscription extensions, and version mappings each keep one bounded pending action in inline columns. Only the variable schedule source phase uses JSON. These values are not request history.

- A stable derived purchase request identity identifies one semantic action, not the public purchase key or Stripe's diagnostic Request ID. Use [[stripeExecution#Completion and recovery|purchase action keys]]; store no separate request UUID.
- The owner action selects routing and fixed parameters. Do not infer it from mutable provider metadata.
- Subscription execution derives request identity from internal purchase identity and action kind. Retain retry origin and nullable UUID sender revision. Inline kind and input columns retain only required facts. Store no pending API/recipe guards, outcome, Product, or Price.
- Customer actions reuse permanent association scope and keep phase, a fresh attempt token, stopped state, and explicit cleanup targets where needed. Native association and phase encode creation and deletion results without pending outcome or result columns.
- Catalog keeps pending phase and original Product name. Derive request identity from its claim and phase; accepted mappings retain results.
- Preserve destination, original execution input, and resource identity needed for recovery. Reuse immutable owner bindings instead of copying them into a transport envelope.
- Reconstruct identical retryable subscription parameters from frozen action inputs. Retain the retryable schedule update's source-phase input. Customer profile snapshots and cutoffs are invocation-local. Exclude credentials and client secrets.

Read and write boundaries reject incomplete action groups and non-null unused inputs. Missing facts remain absent; they do not establish failure or permit retry.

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
| `accountId`, `livemode` | Native string and Boolean | Verified Stripe destination | Bind the association permanently until Customer removal, including between pending actions. |
| `ownedMetadataKeys` | Native string array | Synza accepted metadata ownership | Retain the union of host keys that may exist remotely, including supplied explicit clears. |

Optional provider synchronization sends accepted core profile values to Stripe. Stripe observations do not silently replace those authoritative values.

`ownedMetadataKeys` represents host keys that may remain remotely, not a synchronized-profile cache. [[stripe#Customer lifecycle|Customer synchronization]] owns send, uncertainty, and changed-snapshot rules.

Store no `syncedEmail`, `syncedName`, `syncedMetadata`, or `profileSyncedAt` cache. Store no `pendingSyncEmail`, `pendingSyncName`, `pendingSyncMetadata`, or `pendingRemovedMetadataKeys`. Every explicit synchronization writes the accepted profile.

One pending cleanup action owns its unfinished target. Existing operation links identify owned resources. Successful target closure needs no retained request history. Do not store a separate cleanup inventory, discovery-completed flag, or Subscription-ID discovery pipeline.

Customer phases distinguish creation, synchronization, Checkout expiry, schedule cancellation, DELETE admission (`deleteRequested`), and verified Customer deletion (`deleteVerified`). Each action uses a fresh attempt token and a stopped Boolean. Reuse permanent account and mode; store no pending scope, first-attempt, API/recipe, outcome, or result columns.

Verified creation binds `stripeCustomerId` atomically with the related action-state acceptance. Keep the creation phase while its sender remains active. Unknown creation requires exact scoped correlation and one exclusive native association.

Synchronization and DELETE derive their target from `stripeCustomerId`; they store no duplicate target. Checkout expiry and schedule cancellation keep their explicit cleanup target. [[stripeExecution#Completion and recovery|Completion and recovery]] owns sending, sender stop, and verification.

The admitted Customer DELETE action retains its existing prerequisite barrier and deletion-verification evidence under [[stripeExecution#Customer removal coordination|Customer removal coordination]].

[[stripe#Customer lifecycle|Customer synchronization]] defines owned metadata updates and clearing. No Customer TestClock ID or frozen-time observation is stored.

### Subscription linkage

`synza_stripe_subscription` extends one core purchase through explicit `purchaseId`. Core owns the Customer, request key, target, source, result, outcome, admission, and terminal reason.

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `id` | UUID | Native Jazz identity | Identify the provider extension. |
| `purchaseId` | Core purchase reference | Synza relation | Resolve immutable capture and the retained outcome without copied core columns. |
| `upgradeInvoiceId` | String or null | Verified original upgrade invoice | Bind the invoice to the derived upgrade-action key; `latest_invoice` is not a substitute. |
| `originalScheduleId` | String or null | Verified original schedule binding | Preserve immutable schedule identity independently of the current observed association. |
| `scheduleCreated` | Boolean, default false | Verified schedule-creation checkpoint | Correlate original creation through the derived key. Reuse leaves this false. True requires `originalScheduleId`. |
| `scheduleUpdated` | Boolean, default false | Verified schedule-update checkpoint | Record the verified original update. True requires `originalScheduleId`. |
| `sourceCancellationConfirmed` | Boolean, default false | Verified source-cancellation checkpoint | Bind confirmed cancellation to the prepared source and frozen boundary. Submission alone cannot set it. |
| `subscriptionId` | String or null | `Subscription.id` | Identify the remote target subscription when known. |
| `subscriptionScheduleId` | String or null | `Subscription.schedule`, or `SubscriptionSchedule.id` from the selected operation | Observe the current schedule association. This mutable observation does not replace `originalScheduleId`. |
| `status` | Stripe Subscription status or null | `Subscription.status` | Record verified provider state, not local access. |
| `cancelAtPeriodEnd` | Boolean or null | `Subscription.cancel_at_period_end` | Record the verified provider cancellation setting; null means not established. |
| `checkoutSessionId` | String or null | `CheckoutSession.id` | Correlate Checkout with the original operation and captured version. |
| `appliedSubscriptionItemId` | String or null | Verified Subscription item | Retain verified application to the exact target. Verify its Price against the immutable scoped version mapping; do not copy the Price. |
| `currentPeriodStartAt`, `currentPeriodEndAt` | Nullable native timestamps | Exact applied item in `Subscription.items.data` | Inspect that item's billing-cycle dates. Both endpoints are present or absent. |
| `preparedSourceInvoiceId` | String or null | First verified source preparation | Retain the original invoice where the action requires it. Derive source operation, item, and Price from the unique accepted source owner. |
| `preparedSourcePeriodStartsAt`, `preparedSourcePeriodEndsAt`, `preparedSourceBillingCycleAnchorAt` | Nullable native timestamps | First verified action-specific source preparation | Retain original period, boundary, or anchor only where the action requires it. Resume does not require an old period. |
| `observationRevision` | UUID or null | Accepted mutable observation | Fence competing observations on the unique creating owner, including equal-value writes. |
| `clearancePhase` | Native phase or null | Accepted prerequisite progress | Preserve paid cleanup progress or `removalBeforeCheckout` proof. The removal marker is not an ordered paid phase. |
| `pendingFirstAttemptAt` | Timestamp or null | Original retry origin | Preserve the provider retry window. |
| `pendingSenderRevision` | UUID or null | Sender ownership | Fence sender-state changes. |
| `pendingKind` | Nullable native string enum | Pending action | Select `checkout`, `createSubscription`, `releaseSchedule`, `upgrade`, `updateSchedule`, `clearCancellation`, `configureCardCollection`, `createSchedule`, or `cancelAtPeriodEnd`. |
| `pendingSuccessUrl`, `pendingCancelUrl` | Nullable native strings | Frozen Checkout destinations | Reconstruct identical Checkout parameters. Both are required only for `checkout`. |
| `pendingTargetId` | String or null | Frozen action resource | Retain the schedule for `releaseSchedule`, or the selected default-card ID for `createSubscription`. |
| `pendingSourcePhase` | Plain `s.json()` object or null | Frozen variable schedule phase | Required only for `updateSchedule`; validate the object internally. |

Derive the [[stripeExecution#Completion and recovery|Stripe retry key]] from the internal purchase ID and action kind. Store no separate request identity. Several local assignments can share one Stripe Subscription ID.

Derive upgrade proration from `pendingFirstAttemptAt` under [[stripeExecution#Subscription change coordination]]. The core purchase owns nullable `replacementTiming: immediate | periodEnd` for new same-currency paid replacements. This is not a Stripe recipe or currency-migration marker.

[[storage#Purchase admission|Core admission]] accepts key, source, and exact target together before provider work. Derive logical Plan identity from the retained version and transition from immutable capture. Terminal replay can read that exact version; it never chooses the current version.

[[purchases|Purchases]] owns identity and replay retention. [[billingApi#Return destinations|Return destinations]] owns invocation approval and frozen Checkout URLs. Store no separate purchase-input JSON, saved frontend base, or operation-level return URLs.

Accept [[stripeExecution#Subscription change coordination|source preparation]] before provider mutations. Pruning resolved transport requests must preserve preparation required by continuation or removal.

Resolve exactly one accepted creating source owner through the captured source assignment. Use its retained provider Subscription and verified item, and derive Price from its exact version's verified scoped mapping. Resume aliases are not creators. Reject missing or ambiguous owners.

Pending actions derive target Product and Price from the verified exact-version mapping. Native result bindings and monotonic prerequisite progress establish verification; store no pending outcome. Retire verified, stopped prerequisite inputs atomically with progress. Reentry checks current state or conflicts instead of repeating completed work.

Direct creation reuses `subscriptionId` for its verified result and retains frozen card input while unfinished. Store no default-card cache or duplicate first-invoice column. Follow [[stripe#Subscription operations|activation verification]].

Pending action kind, retry origin, sender revision, and action-specific inputs form one validated group. Unused inputs must be null. Clear the group atomically only when sender-stop retention permits it. Validate frozen source-phase metadata, tax settings, and discounts. Do not replace them with constants.

Use one nullable UUID sender revision for subscription actions. Changing sender state changes the revision, which fences acceptance against intervening state changes. Do not replace this fence with a Boolean or retain a sender-stop timestamp.

Commercial and inclusion terms remain on the referenced exact Plan versions.

Accept native verified correlation and its related local checkpoint together. Reject changed established bindings. Derive every operation read and request destination from the retained Stripe Customer association's immutable `accountId` and `livemode`, not current configuration. Store no operation scope copy. Retain the association through cleanup.

`originalScheduleId` is immutable once bound. Creation and update markers refer to that schedule. A false creation marker can mean verified reuse, not missing creation evidence. A true update marker records a verified result, not merely an attempted write.

Reentry with an original schedule binding must not create a replacement when the mutable association clears. Delayed creation correlation gives the exact original creation key priority over later schedule-reuse metadata.

Source-cancellation recovery uses `sourceCancellationConfirmed` only after verified checkpoint acceptance. Reuse the prepared source and boundary; add no duplicate source-period snapshot. While unresolved, retain original request inputs and necessary result evidence. Missing inputs do not establish cancellation.

Before the verified cancellation checkpoint exists, fence continuation and acceptance against the exact frozen request ID. Another request's matching cancellation state cannot establish the original result.

[[storage#Purchase admission|Purchase admission]] also checks Customer and logical Plan across keys, versions, and Groups. Resolve assignment versions to logical Plan identity and include scheduled assignments and unresolved operations. Representation and lookup must support this check; an ordinary index does not enforce it.

Retain the recorded terminal business outcome and enough result data to replay it for the key's lifetime. Compacting completed provider requests must preserve this evidence. No permanent raw request history is required. These declarations do not verify replay or the compact representation.

Select the exact applied item before storing its observed period. Do not aggregate unrelated items or take the first item by position. A missing observation does not clear known facts. Reject ambiguous matching items. Observed provider dates do not establish paid coverage.

Validate preparation by action under [[stripeExecution#Subscription change coordination|source preparation]]. Resume can use immutable source-owner identity without a persisted period group. Reject missing required invoice or period facts, invalid ordering, and fractional Stripe seconds. Preserve original bindings.

Only the unique accepted creating owner stores mutable assignment observations. Resume aliases read that owner; they do not copy status, cancellation, or item periods. Preserve unobserved fields and paired period endpoints.

Before provider reads, capture owner identity, bindings, observations, and revision atomically. Recheck that capture at acceptance. Every accepted mutable observation gets a fresh revision, even when values are equal. Changed preparation requires fresh provider reads outside database retries. Historical coverage and completed replay do not advance this revision.

Do not store Stripe Subscription `startedAt`, `cancelAt`, `canceledAt`, or `endedAt` inspection columns. Keep core assignment `endedAt`. Provider observations do not replace applied-terms, payment, or source-cancellation verification.

Applied terms and the accepted provider payment outcome remain distinct acceptance requirements:

| Required fact | Purpose |
| --- | --- |
| Applied target terms | The retained verified item and immutable scoped version mapping identify the expected terms. Verify incoming Price evidence; do not retain a duplicate Price identity. |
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

Local reads expose basic invoice facts, not allocations or permanent line attribution. All invoice projection writers check and advance `observationRevision`.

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

Store no Customer or Subscription payment-default projection or revision. Saved-method summaries do not identify the default or the method used for a payment. Lifecycle verification requires no payment-default read.

Set `detachedAt` only from verified detachment facts. Accepted detachment is terminal; later deliveries must not clear it. It marks the association, not Customer deletion. [[customers#Removal|Customer removal]] governs deletion and history.

Shared receipts retain ownerless terminal evidence under [[stripeNotifications#Notifications and reconciliation|notification acceptance rules]].

### Webhook event

`synza_stripe_webhook_event` stores event identities, scheduling, claims, and diagnostics. Execution follows [[stripeExecution#Processing and recovery decisions|processing]] and [[stripeNotifications#Notifications and reconciliation|delivery rules]].

| Field | Type | Source | Purpose |
| --- | --- | --- | --- |
| `id` | UUID | Native Jazz identity | Identify the shared receipt. |
| `eventId` | String | `Event.id` | Unique delivery-processing identity. |
| `type` | String | `Event.type` | Identify the notification during inspection and failure diagnosis. |
| `apiVersion` | String | `Event.api_version` | Preserve the pinned provider snapshot version. |
| `accountId`, `livemode` | String, Boolean | Verified destination | Bind work and terminal evidence to the provider scope. |
| `paymentMethodId` | String or null | Signed payment-method recovery input | Index terminal detachment independently of processing status or Customer ownership. |
| `invoiceId` | String or null | Signed invoice identity | Select invoice work; retain the key for completed draft deletion. |
| `workKind` | Nullable native string enum | Selected work | Select `lifecycle`, `paymentMethod`, `checkoutCompleted`, `schedule`, `invoicePaid`, `invoice`, or `upgrade`. |
| `stripeCustomerId` | String or null | Signed Customer identity | Retain kind-specific ownership correlation. |
| `subscriptionId` | String or null | Signed Subscription identity | Retain kind-specific Subscription correlation. |
| `operationId`, `planVersionId` | Nullable native strings | Selected signed metadata | Retain original operation and exact-version correlation. |
| `metadataRequestId`, `requestKey` | Nullable native strings | Signed metadata and event request | Keep metadata request identity distinct from the event request key. |
| `scheduleId`, `releasedSubscriptionId` | Nullable native strings | Signed schedule facts | Retain schedule and released-Subscription correlation. |
| `checkoutSessionId` | String or null | Signed Checkout identity | Retain original Session correlation. |
| `status` | `pending`, `processing`, `processed`, or `blocked` | Stripe integration processing state | Separate durable pending work, active claims, accepted completion, and stopped automatic attempts. |
| `claimId` | String or null | Stripe integration processing ownership | Prevent a superseded worker from committing; absent before claiming. |
| `claimedAt` | Timestamp or null | Stripe integration claim acceptance | Record the current accepted claim time for the execution owner's lease calculation. |
| `attemptCount` | Integer, default `0` | Stripe integration accepted claims | Count accepted initial claims and reclaims, not Stripe SDK retries or redeliveries. |
| `blockedReason` | String or null | Stripe integration classification | Stable machine reason required for `blocked` work; derive blocked diagnostics from this value. |
| `receivedAt` | Timestamp | Synza verified receipt | First verified local receipt recorded for this event; inspect receipt-to-processing delay. |

Processing input belongs to the Stripe integration, not Synza core.

The current inventory includes native `id` and both scope columns. Inline work columns retain verified snapshot facts. Clear kind and inputs only at accepted completion, not because the selected contract changed. Store no default-observation flag, `processedAt`, or `updatedAt`. Exclude credentials and raw signed bodies.

The generated app schema owns the stored shape. The Stripe API version remains a separate provider boundary. The fresh-store policy adds no legacy envelope decoder or existing-store migration.

All kinds share receipt identity, claims, retries, and atomic completion. Unfinished work requires complete kind-specific column groups. Reject invalid combinations and non-null unused inputs at read/write boundaries. Native terminal keys remain separate for indexed protection.

Kind `lifecycle` supports Subscription created, updated, and deleted notifications. The original operation selects direct creation, scheduled activation, or accepted lifecycle verification. Preserve signed request and metadata identities when they prove the original direct creation.

Lifecycle work has no payment-default observation flag and performs no default read.

Kind `paymentMethod` retains PaymentMethod ID, nullable Customer identity, and signed destination. Derive detachment from event type. Valid default-only events are acknowledged and ignored without a receipt or queue work.

Kind `checkoutCompleted` retains original operation, exact Plan version, metadata request, Checkout Session, Customer, and Subscription identities. Missing correlation blocks processing. Keep signed event `requestKey` distinct from `metadataRequestId`.

Kind `schedule` retains schedule, Customer, Subscription, released-Subscription, and request correlation identities. Do not store notification phases, schedule status, end behavior, or terminal dates. Verify provider configuration and closure against the captured operation. Preserve successor and acceptance checks. Schedule observations do not activate targets.

Kind `invoicePaid` retains correlation to the original invoice and operation, not signed `invoiceLines` or periods. Parent metadata identifies the operation and exact version. An unfinished direct creation verifies initial activation; accepted assignments use their verified item binding for coverage.

See [[stripe#Payment coverage evidence|renewal verification]] and [[stripeNotifications#Notifications and reconciliation|signed admission]] for processing requirements.

Kind `invoice` retains invoice identity and destination, not deleted-draft amounts, memo, URL, or display dates. Completed `invoice.deleted` receipts retain terminal deletion evidence. Pending and blocked receipts do not establish accepted deletion. Deletion creates no financial projection.

An unpaid upgrade can leave its target metadata on later source renewal invoices. For `subscription_cycle` only, resolve the unique accepted creating source owner before verifying source coverage. Use the retained source assignment and Subscription binding, excluding resume aliases. Derive both coverage bounds from the original paid invoice, not current Subscription periods. Renewal neither activates nor closes the upgrade.

Require exactly one creating source owner and its verified item. Derive Price from the owner's exact version mapping. Duplicate creators return `OUTCOME_UNKNOWN` without billing effects or receipt completion. No duplicate prepared-owner ID is required.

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
- `processed` requires atomic acceptance of local effects and clearing all ten work columns. Retain the method key for detachment and invoice key for draft deletion. Status proves completion; no completion timestamp is stored.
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
| `mappingVerifiedAt` | Timestamp or null | Accepted mapping verification | Preserve the explicit verified-mapping marker; IDs alone do not establish readiness. |
| `publicationClaim` | UUID or null | Synza coordination | Non-expiring ownership token. Claim admission checks all versions of the logical Plan. |
| `publicationScope` | String or null | Verified Stripe account and mode | Prevent a different destination from reusing or changing the mapping. |

Commercial terms, including resolved [[catalog#Tax treatment|tax treatment]], remain in the core Plan version. Preserve the verified-mapping marker and logical `planId` query denormalization. Readiness requires the [[stripe#Catalog publication|accepted verified mapping]].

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

- Customer association: resolve by core Customer or non-null Stripe Customer ID. Use its retained account and mode for existing work, including cleanup. Follow [[storage#Customer identifiers|Customer uniqueness acceptance]].
- Product mapping: resolve one mapping per exact Plan version; look up shared Product work by logical Plan. Product and Price IDs are not unique across version mappings.
- Subscription linkage: resolve one extension by core purchase ID, then by Checkout Session and provider Subscription or schedule ID. Join core purchase capture for Customer and assignment lookup. Provider Subscription lookups can return several operation or assignment links.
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

Representation, provider reads, and recovery require verification against the approved contract. The physical inventory does not prove support or authorize removal of retained work.

Use [[setupCustomer|Customer setup]], [[reportUsage|Usage reporting]], and [[selectPlan|Plan selection]] to identify reads and writes. [[storage|Storage]] owns atomic acceptance; [[stripeExecution|Stripe execution]] owns provider coordination and recovery.
