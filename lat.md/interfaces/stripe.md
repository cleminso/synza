# Stripe

This contract defines Stripe mappings, verification, and failure behavior. It records intended scope, not implemented support or tested compatibility.

Linked domain contracts own billing policy. The scope, operation paths, and notification set below are agreed targets, not implementation claims. Changing them requires an explicit contract revision.

[[stripeNotifications|Stripe notifications]] owns selected incoming events, observation refresh, and development delivery retry. This page owns outbound operations, verification, and provider retry rules.

## Table of contents

Read the operation contract, its provider constraints, and its acceptance examples.

- [Integration scope and API version](#integration-scope-and-api-version)
- [Catalog publication](#catalog-publication)
- [Customer lifecycle](#customer-lifecycle)
  - [Customer removal](#customer-removal)
- [Subscription operations](#subscription-operations)
  - [Future intent and upgrade conflicts](#future-intent-and-upgrade-conflicts)
  - [Same-Plan resume](#same-plan-resume)
  - [External subscription changes](#external-subscription-changes)
- [Payment coverage evidence](#payment-coverage-evidence)
- [Operation identity and correlation](#operation-identity-and-correlation)
- [Remote execution and local acceptance](#remote-execution-and-local-acceptance)
- [Financial records and host interaction](#financial-records-and-host-interaction)
- [Implementation research](#implementation-research)
  - [Cancellation-only pending update](#cancellation-only-pending-update)
- [Related work](#related-work)

## Integration scope and API version

One logical billing store serves one Stripe account and one mode or sandbox. API requests and snapshot event rendering use `2026-10-28.endive`.

Pin the API version explicitly; do not infer it from the SDK or automatically follow later releases. [Stripe versioning](https://docs.stripe.com/api/versioning) defines request and webhook version selection. This contract does not establish tested SDK compatibility.

All Synza runtimes sharing the billing store use the same account and mode or sandbox. Different scopes require separate stores. [[storage#Store options|Store requirements]] still apply, including one process per embedded SQLite directory.

The host configures one snapshot webhook registration, one signing secret, and one route through `billing.handler(request)`. Verify the raw body with that secret. [[stripeNotifications#Notifications and reconciliation|Notifications]] owns the event list. Thin notifications are not used.

The host owns credentials and registration configuration. Build the public webhook URL from the explicit deployed API origin, configured root path, and `/webhook`. The default path is `/synza/webhook` under [[billingApi#Client commands|HTTP routing]]. Do not discover the public URL from request headers or register it automatically.

Credential rotation within the same scope is allowed. Customer associations retain account and mode through cleanup until removal. Subscription reads and requests derive that immutable destination from the retained association, not current configuration or copied extension columns. Catalog mappings and shared webhook receipts keep independent scope. [[setup#Integration configuration and lifecycle#Plugin configuration|Plugin configuration]] owns credentials.

Initial subscription operations use `charge_automatically` and the Stripe `card` payment-method type. Configure cards explicitly; do not inherit Dashboard-enabled payment methods. `send_invoice`, non-card methods, and delayed-payment methods are outside this scope. This restriction does not remove local financial-summary reads or observation of provider records.

## Catalog publication

Resource sharing, publication readiness, and incomplete-publication behavior are agreed. Matching evidence and recovery mechanisms need implementation and verification.

### Agreed rule

Follow [[catalog#Catalog validation|validation]], [[catalog#Pricing, currency, and amount units|price normalization]], and [[catalog#Version publication|version identity and retention]]. [[catalog#Purchase version selection|Catalog]] owns purchase target selection and capture.

Use one Stripe Product per logical paid Plan. Exact Plan versions may share a Price only when all relevant Stripe billing terms match, not only the amount. Separate Stripe Products are unnecessary solely to preserve local version history.

Publication is one-way: local declarations and resolved merchant tax policy define offer terms. Create or update the Product, reuse or create a matching Price, then store their IDs against the exact local version. Stripe reads resolve configured defaults, verify execution, or recover results; they do not reinterpret captured versions.

Independent Plans may execute Stripe publication calls in parallel. Within each Plan, the Product step precedes the Price step, including Price reuse. Parallel calls do not bypass validation or local acceptance.

[[stripeExecution#Publication coordination|Publication coordination]] owns overlapping publishers and shared Product writes. No cross-run queue or latest-name guarantee is selected.

A paid target version becomes purchase-ready only after [[storage#Jazz transaction acceptance|Jazz acceptance]] of its complete Product/Price mapping with established matching billing terms. Keep the previous ready version available while its successor is incomplete.

[[catalog#Purchase version selection|Catalog]] owns current-version selection. A name-only synchronization attempt does not clear an existing accepted mapping.

Matching evidence covers Product association, amount, currency, recurrence, the supported pricing model, and effective tax treatment. Resolve applicable defaults instead of treating missing or unspecified tax values as proof of matching treatment.

Use explicit merchant tax behavior when supplied. Otherwise read `defaults.tax_behavior` under the pinned API version. `inferred_by_currency` means exclusive for USD and inclusive for EUR, regardless of customer location. Block paid publication if neither source establishes the intended treatment.

Set explicit `tax_behavior` on new Prices and capture it in the exact Plan version under [[catalog#Tax treatment|versioned tax terms]]. An existing Price's explicit setting overrides its account default. For an unspecified Price, use the Stripe account default to verify the match, not the explicit Synza setting.

Do not override merchant configuration with a universal exclusive default. Selecting tax behavior does not enable automatic tax calculation or authorize changes to existing Prices.

Automatic tax also requires [active merchant registrations](https://docs.stripe.com/tax/registering) in the jurisdictions where collection is required, configured Tax settings, and a usable Customer location. Enabling `automatic_tax` alone does not establish collection. Synza does not provision tax registrations or enable automatic tax.

Publication readiness does not establish [[provider#Verification and uncertain outcomes|payment or accepted access]].

Check publication completeness separately from declaration changes. Repeating unchanged declarations must not skip incomplete publication.

Use sufficient authenticated API responses or retained mapping evidence to establish matching terms. This does not require an extra GET after every successful creation. [[stripe#Remote execution and local acceptance|Remote recovery]] owns unknown creation outcomes and uncertain local acceptance.

An accepted scoped exact-version mapping establishes the Price's fixed base terms. Subscription verification reuses that proof and checks current resource, item, currency, quantity, and invoice bindings. It does not repeat publication's complete Price-shape validation.

Tax evidence remains current: the mapping does not record whether accepted treatment depended on an account default. Use an authenticated Price observation to distinguish explicit treatment from unspecified treatment; resolve the account default only for the latter. Stripe permits setting previously unspecified tax behavior, but not changing an explicit inclusive or exclusive value. See [Price updates](https://docs.stripe.com/api/prices/update).

The server-side `@synza/stripe` library exposes `publishCatalog` and read-only `previewCatalog` for trusted deployment code. Supply Jazz, its generated app with the core and Stripe tables and permissions, and a Stripe SDK client. These library calls do not close supplied Jazz. The `/effect` exports run the same operations.

`synza publish` uses the configured Stripe plugin's catalog capability. It reuses captured credentials without starting billing processing. [[setup#Integration configuration and lifecycle#Catalog publication configuration|Publication configuration]] owns connection acquisition in both storage modes. Startup does not publish the catalog.

Use `reconcileCatalogRequest` only after stopping the publisher that owns the blocked claim. Supply the exact Plan version ID, original request ID, and observed Stripe resource ID. The function verifies the resource and records progress without publishing or sending a Stripe write.

The original request ID derives from the retained claim and Product or Price phase. Pending state keeps the phase and original Product name, not a separate request ID, action kind, or result ID. Accepted mappings retain verified results.

### Stripe behavior

Stripe Products describe offers. Prices describe their amount, currency, and recurrence. One Price can serve multiple purchases; one Product can have several Prices.

[Stripe's catalog model](https://docs.stripe.com/products-prices/how-products-and-prices-work) recommends distinct Products for distinct customer options. Its [portal integration guide](https://docs.stripe.com/customer-management/integrate-customer-portal) identifies amount, currency, and interval as fixed Price attributes.

[Stripe tax settings](https://docs.stripe.com/tax/products-prices-tax-codes-tax-behavior#set-default-tax-behavior) can supply default tax behavior when a Price has no explicit behavior.

Stripe recommends account-level Automatic behavior: exclusive for USD/CAD and inclusive for other currencies. This is separate from enabling Checkout `automatic_tax`.

### Acceptance examples

Use these cases to check the selected mapping and publication contract.

- Change only a Feature limit. Apply the [[catalog#Version publication|version rule]]; matching billing terms permit reuse of the mapped Price.
- Change the normalized amount. Preserve existing assignment mappings while publishing the target billing terms.
- Change the resolved tax treatment. Create a new exact version; do not rewrite the previous version or its Price.
- Cannot resolve the merchant's tax treatment. Keep publication incomplete rather than guess.
- Create a Product, then fail before Price publication. The successor remains incomplete. Recovery reuses or resolves that Product before continuing the Price step.
- Repeat publication with unchanged declarations after that failure. Resume incomplete work rather than reporting that nothing needs publication.
- Lose the original request context after an interrupted creation. Do not restart with a fresh create merely because the mapping is absent. Reconciliation may require manual work and may leave publication blocked.
- Two publishers find no Product for different versions of the same logical Plan. That absence alone must not authorize two independent Product creations.
- Pro v3 becomes ready before Pro v2 finishes. Later completion of v2 does not make it current.

For creation-response loss or Stripe success followed by local rejection or uncertainty, use the [[stripe#Remote execution and local acceptance#Acceptance examples|remote recovery examples]].

**Checkout across publication:** assume the [[subscriptions#Accepted access|acceptance requirements]] are satisfied when Checkout completes.

1. Capture Pro v2 and its terms, then create Checkout using Price A.
2. Publish purchase-ready Pro v3 using Price B.
3. Complete the original Checkout. Synza assigns v2.
4. After the assignment ends and no unresolved purchase remains, an eligible new purchase selects v3. Reselecting occupied Pro preserves v2.

The result is unchanged if v3 shares Price A but changes allowance terms. A shared Stripe Price does not substitute another local version.

## Customer lifecycle

Synchronize accepted local Customer details with the intended Stripe association without creating duplicate provider Customers.

### Agreed rule

Follow [[provider#Customer synchronization|association and synchronization obligations]] and [[setupCustomer#Failure boundaries|setup failure boundaries]]. [[customers#Setup and profile|Customers]] owns local profile semantics.

Reserve metadata keys beginning with `synza_` for internal references. Reject host collisions at the Stripe adapter boundary before provider mutation, not during provider-independent core setup.

The host owns keys supplied in its metadata map. Replacing that local map does not replace all Stripe metadata:

- Send current host-owned keys and values.
- Explicitly clear owned keys removed from the current map, including keys retained after uncertain writes.
- Preserve unrelated remote keys and internal references. Do not clear the whole remote map.
- Accept the [[stripeSchema#Stripe tables#Customer association|owned-key union]] before any send, including Customer creation. Include every supplied key, including explicit clears. Retain this union for the association's lifetime, including after success.

External writers must avoid owned keys. An empty string clears a Stripe key; the local host value remains unchanged. Set required correlation metadata explicitly on each relevant object rather than assuming inheritance.

Every explicit synchronization writes the current accepted core profile. Do not skip unchanged values through a synchronized-profile cache. Treat empty host metadata values as absent Stripe keys; preserve the authoritative host map in Synza.

Keep the exact sent snapshot and original retry cutoff within the sending invocation. UPDATE sends the current accepted full snapshot as best-effort work. Errors remain visible without undoing local acceptance.

UPDATE has no durable sender lock or pending action. Concurrent or delayed writes can arrive out of order. No global ordering, permanent profile equality, or resynchronization loop is promised.

Retain the owned-key union after successful creation or updates. Later explicit synchronization can clear keys restored by a late old write. The union can grow and reach provider limits; errors remain visible.

Creation recovery verifies the scoped original request and exact Customer correlation, or uses an independently verified original result. Accept the exclusive association separately from profile synchronization. Changed profile values do not invalidate a creation binding. Unknown creation never permits blind creation with a new key.

Verified creation records the native Customer association atomically with related creation completion, not a duplicate pending result. The original creation token and sender state fence creation recovery; UPDATE does not use them.

Merchant-enabled billing-profile edits remain provider-side. They do not overwrite the host's authoritative Synza Customer profile. Later outbound host synchronization can replace overlapping provider fields; this is not bidirectional profile synchronization.

### Stripe behavior

Stripe [metadata updates](https://docs.stripe.com/metadata) merge supplied keys. Removing a key requires an empty-string value; clearing the map requires an empty-string metadata value. Metadata does not generally copy between related objects.

### Acceptance examples

Use profile changes and concurrent setup to test the association contract.

- Remove a previously synchronized host metadata key while unrelated remote keys exist. Clear only the removed owned key.
- Supply a host key beginning with `synza_`. Reject provider synchronization without changing accepted core profile values or internal references.
- Request synchronization twice for the same accepted Customer. Reuse the association and write on both explicit requests.
- Lose an UPDATE response, then explicitly synchronize again. Send the current full snapshot without waiting for the old sender; retain all owned keys for later repair.
- Lose a creation response, then start removal. Resolve and bind the original Customer without synchronizing its obsolete profile. Unknown creation remains blocked.

### Customer removal

[[customers#Removal|Customer removal]] owns local disablement and deletion. This mapping defines the Stripe cleanup required before local removal can complete.

The associated Stripe Customer is dedicated to Synza billing. Do not share it with another billing owner. Verify its exclusive association, account, and mode before deletion. Provider-owned records without a verified association block removal.

- After accepted local disablement, resolve only an unknown original `customers.create` result. Bind that exclusive association without profile synchronization or blind recreation.
- Delete a known Stripe Customer directly. Do not wait for known-target purchase or profile senders, or discover, expire, or cancel Checkout Sessions or schedules.
- Verify scoped deletion or explicit absence and retain that evidence only in memory for final local acceptance. Retry an unknown DELETE idempotently or verify its result. No durable deletion checkpoint, separate DELETE-admission barrier, universal post-DELETE Subscription GET, or commercial-history reconstruction is required.
- Add no refund or invoice-create, invoice-pay, or invoice-void commands.

DELETE derives its target from the native association. [[stripeExecution#Customer removal coordination|Removal coordination]] owns deletion evidence and final identity checks. Removal does not first close purchases. Normal purchase recovery remains unchanged.

Stripe's pinned [Customer deletion contract](https://docs.stripe.com/api/customers/delete?api-version=2026-10-28.endive) cancels active subscriptions and prevents new subscriptions for that Customer. Stripe's [low-level error guidance](https://docs.stripe.com/error-low-level) treats GET and DELETE as idempotent. A [canceled subscription cannot reactivate](https://docs.stripe.com/api/subscriptions/cancel?api-version=2026-10-28.endive).

[[customers#Removal|Customers]] owns the guarantee and its limits. Provider deletion does not establish physical erasure of Stripe or Jazz storage.

## Subscription operations

Map each agreed Synza transition to supported Stripe operations. Allowance replacement does not determine monetary proration.

### Agreed rule

Use [[subscriptions#Plan selection|selection rules]], [[subscriptions#Cross-currency replacement|currency replacement]], and [[subscriptions#Scheduled activation|activation timing]]. [[selectPlan|Plan selection]] owns their execution sequence.

| Operation | Selected Stripe path |
| --- | --- |
| New paid purchase, including Free-to-paid | Capture the exact target. Use direct creation when the live Customer has an eligible default card; otherwise use subscription-mode Checkout within the card-only scope. |
| Different-Plan cross-currency replacement | Subscription-mode Checkout creates a new provider Subscription. Keep its separate source-cancellation and payment acceptance rules. |
| Immediate paid upgrade in the same currency, including differing billing intervals | Confirm release of an attached schedule and clearing of pending cancellation before updating the existing provider Subscription with `payment_behavior: "pending_if_incomplete"` and `proration_behavior: "always_invoice"`. Retain the billing anchor for matching intervals; reset it at the change for differing intervals. |
| Scheduled same-currency paid-to-paid change: lower or equal amount, or retained `periodEnd` intent | Stripe Subscription Schedule, including when intervals differ. Stripe executes the future phase; Synza retains local intent and verifies the result. Do not use local timed provider updates as an alternative execution path. |
| Paid-to-Free | Release an attached schedule, then set `cancel_at_period_end: true` and retain the Free target on the purchase. Confirm future intent without creating an assignment. Verify cancellation again for boundary activation. Do not cancel immediately instead. |

These are agreed paths, not verified integration support. [[purchases#Identity and captured intent|Captured replacement timing]] governs existing same-currency operations. A captured `periodEnd` target remains scheduled even when its price would select an immediate upgrade for a new request.

Direct creation reads the bound live Customer's `invoice_settings.default_payment_method`. Verify the method's Customer, account, mode, and card type. Cached saved-method summaries do not establish a default. Without an eligible default, retain the Checkout path; legacy `default_source` does not select direct creation.

The confirmed admitting invocation selects a route and sends its request. SDK retries preserve the method ID, parameters, and key. Repeated calls recover the original payment resource.

Before admission, require both approved Checkout destinations for paid start and cross-currency replacement. These flows can initiate Checkout; saved-card route selection occurs later. Missing destinations must not retain purchase occupancy.

Use `collection_method: "charge_automatically"` and `payment_behavior: "allow_incomplete"` for the direct saved-card attempt. A returned Subscription does not grant access. Verify its bound terms and qualifying current paid invoice before local activation. If payment needs interaction, return the existing invoice's usable hosted URL.

Stripe's pinned [creation contract](https://docs.stripe.com/api/subscriptions/create?api-version=2026-10-28.endive&query=payment_behavior) distinguishes this mode from `default_incomplete`, which does not attempt payment. Do not copy a creation recipe that leaves confirmation unimplemented.

Initial activation can use a later verified current paid cycle of the bound Subscription. Do not retain a duplicate first-invoice identity solely for that activation. This exception does not change original-invoice correlation for upgrades or retained invoice-paid work.

[[subscriptions#Immediate upgrade charges|Immediate upgrade charging]] owns the unpaid-source gate and interval-specific charging rule. Keep the source assignment until target activation is accepted. Verify the accepted provider payment outcome for the exact intended invoice and applied target terms separately. A returned Subscription or pending-update notification alone is insufficient. A paid upgrade that creates no invoice remains unresolved. [[customers#Removal|Customer removal]] separately deletes owned records.

[[stripeExecution#Subscription change coordination|Change coordination]] owns source preparation and the upgrade proration instant. Update one existing item and continue payment on the original invoice without repeating the upgrade.

For upgrade closure, close without activation only when all these facts are verified:

- The exact original invoice is `void`, with a valid void timestamp.
- The same source item, quantity, Price, and billing-cycle anchor remain applied.
- No pending update remains.
- A complete payment-allocation list has no live allocation. Historical paid or canceled allocations are allowed; open or unknown allocations block closure.

Unknown invoice or purchase execution does not block [[customers#Removal|deletion of the verified associated Customer]]. Removal deletes owned purchase records without an intermediate closure outcome. It cannot accept local activation or establish that Stripe never charged.

Closure without activation does not require zero historical paid amounts or credits. It does not require equality with the old source period. Positive upgrade acceptance still preserves frozen source preparation and verifies the target period under [[stripe#Payment coverage evidence|payment evidence]]. Expiry alone does not establish closure. Record `closedWithoutActivation` with a reason; it does not assert that money was never paid. Refunds remain host-managed; add no financial mutation.

Retain the original invoice result when known. Without it, identify exactly one candidate through the original event request key or exact Invoice parent operation, request, and target-version metadata. Metadata alone identifies the invoice. It does not prove that the original request created the invoice or that no other writer changed it. Payment and applied-term verification remain separate.

If the response and checkpoint are lost and invoice metadata retains source values, a later payment request does not identify the original invoice. Keep the outcome unknown, even after payment; matching proration amounts or current Subscription state is insufficient.

Schedules confirm future purchase intent, not target assignment or access. At or after the boundary, independently verify payment and applied terms, or Free-target cancellation evidence, under [[subscriptions#Scheduled activation]]. No pre-boundary service acceptance is permitted.

An abandoned scheduled target can retire automatically only for a verified `released` or `canceled` schedule strictly before the original boundary. Verify the exact schedule, destination, Customer, source, and captured configuration. Require a valid closure timestamp within the original source period and no later than verification.

For release, require no attached Subscription and the exact original released Subscription. For cancellation, require no attached Subscription and verified source termination at the same instant. A `completed` or `aborted` schedule alone does not establish this closure.

Verify that the target never activated, original request execution is resolved, the source retains verified terms, and current local fences still permit closure. An unrelated invoice is not a blanket veto. At or after the boundary, unknown activation remains blocked. Source termination is verified and accepted independently of target closure.

Cross-currency replacement follows [[provider#Cross-currency verification|verification sequencing]] and [[subscriptions#Cross-currency replacement|overlap and compensation rules]]. It does not use a Subscription Schedule, even when the interval changes. The same-currency timing marker does not classify or migrate currency replacements.

After verified Checkout payment, Synza's internal processor continues the captured cross-currency operation, including source period-end cancellation. The host does not need another `subscribe` call. Command reentry and notification processing share the original request identities and acceptance rules. Unknown outcomes remain pending or blocked under [[stripeExecution#Processing and recovery decisions|recovery rules]].

### Future intent and upgrade conflicts

[[subscriptions#Conflicting and future changes|Future-intent rules]] own which requests replace future intent. Confirm cleanup before the dependent mutation.

Replace a verified paid scheduled target by updating that schedule at the original boundary. Do not release and recreate it. Preserve the current phase's supported inputs. Verify new provider intent before atomically replacing the source's confirmed future-purchase pointer. Keep pending replacement separate.

If replacement crosses the boundary unresolved, quarantine affected target activation. Reconcile original execution and current applied terms before selecting the permitted target. Preserve independently verified source coverage without grace and leave unrelated add-ons unchanged.

One ordinary same-currency host upgrade call includes schedule release and cancellation clearing internally, even when intervals differ. Confirm both required results before the payment-gated update. Clear each corresponding local future intent only after its provider cleanup is confirmed. Cross-currency replacement rejects conflicting future work; it does not use this cleanup path.

Conversions between cancellation, including a Free target, and a paid schedule also run in one selection call. Clear cancellation before creating the paid schedule. Release the paid schedule before confirming source period-end cancellation for Free. Do not preserve a superseded future phase. Retain the original boundary. No separate resume call is required.

Cleanup and the dependent change are not atomic. If cleanup fails, do not send the dependent mutation. If its outcome is unknown, reconcile it first and preserve confirmed progress. Once cleanup is confirmed, failed upgrade payment does not restore prior future intent; the old Plan renews unless another accepted action changes it.

Retire verified prerequisite inputs atomically with monotonic progress. Every mutable subscription action uses [[stripeExecution#Subscription change coordination#Upgrade request execution|immutable request admission]], without sender-stop proof. Before dependent mutations on reentry, verify completed steps against current state or report a conflict. Never repeat a completed step to clear later external intent.

While provider work remains unresolved, reject competing Plan changes. Continue the existing operation only with its original key, frozen body, and retry cutoff. Check current provider state separately from original execution and recheck source, intent, and observation freshness at local acceptance.

### Same-Plan resume

[[subscriptions#Same-Plan resume|Subscriptions]] owns resume semantics. Selecting the current Plan releases its scheduled Plan replacement and clears cancellation, as applicable. With nothing pending, it is a no-op; do not clear unresolved payment operations.

Use the returned Stripe state to confirm the required result. Do not require an extra fetch after every successful response. Reconcile missing, conflicting, or unknown evidence before accepting resume. This mapping does not replace the local assignment, version, or allowances.

Resume reuses the original assignment, source item, and Price and verifies current schedule/cancellation clearance. It does not require equality with a saved old period after renewal.

Derive source item and Price from the unique accepted creating source owner. Completed clearance survives retirement of its wire inputs. Reentry verifies current clearance or conflicts; it does not silently undo later external intent.

### External subscription changes

[[subscriptions#Accepted access|Subscriptions]] owns acceptance of external changes. Synchronize Stripe status and dates without treating every provider edit as a supported local Plan transition.

Accept verified period-end cancellation. Accept its reversal when no conflicting scheduled work exists. Verify immediate termination as the end of source coverage and new allowance earning; preserve accepted report decisions, consumption effects, and unrelated Entitlements.

External Plan replacements and externally authored schedule phases are unsupported by Synza's Stripe integration. Do not promise exact-version import or automatic correction back to local terms. Continue verification of Synza-initiated operations and their captured scheduled targets.

For supported existing-resource observations, verify the intended state on the correct owned resource. Complete purchase actions only with [[stripeExecution#Completion and recovery|original execution evidence]].

Request metadata can locate work. It does not replace resource ownership, terms, payment, original execution evidence, or the final transaction's successor and removal checks.

### Stripe behavior

Stripe supports [pending updates](https://docs.stripe.com/billing/subscriptions/pending-updates) with `payment_behavior: "pending_if_incomplete"` for supported collection and payment methods. Updates that produce no invoice do not necessarily create a pending update.

[Stripe prorations](https://docs.stripe.com/billing/subscriptions/prorations) can credit unused service that was not paid. Follow the domain's unpaid-invoice gate rather than assuming all credited time was settled.

[Changing a Price](https://docs.stripe.com/billing/subscriptions/change-price) to a different billing interval starts the new period on the change day. Stripe credits unused source time and invoices the full target period. Disabling proration omits that credit; it does not preserve the old anchor.

A zero-value paid invoice differs from an absent invoice. No invoice-free upgrade acceptance or pinned-version compatibility is claimed here.

[Subscription schedules](https://docs.stripe.com/billing/subscriptions/subscription-schedules) apply future phases. When a schedule is attached, Stripe recommends modifying it through the schedule API rather than making competing direct subscription updates.

Schedule retries require the original source-phase inputs and frozen target. [[stripeExecution#Completion and recovery|Completion and recovery]] owns snapshot retention and retirement. Activation uses native intent and independent provider verification.

For paid-to-Free and [[provider#Cross-currency verification|source cancellation verification]], verify the resulting `cancel_at_period_end: true` state and original boundary. Stripe's [cancellation contract](https://docs.stripe.com/billing/subscriptions/cancel) distinguishes stopping a pending cancellation from reactivating an already canceled subscription.

### Acceptance examples

Use Stripe-specific edge cases alongside the existing domain examples.

- Select a higher-priced paid target with the same currency and interval. Verify payment and applied terms before immediate prorated replacement.
- Change USD 20/month to USD 200/year, or USD 20/year to USD 50/month. Credit unused paid source time, invoice a full target period, and reset the billing anchor. Verify the exact paid invoice and applied terms before access.
- Change USD 200/year to USD 20/month. Schedule at the source period end; do not compare monthly-equivalent amounts.
- Request an immediate upgrade with an unpaid current invoice. Block the upgrade until that invoice is resolved.
- Replace a paid scheduled target with another target selected for `periodEnd`. Keep the original boundary and verify the updated schedule. A new immediate upgrade instead follows the confirmed-cleanup path; reentry preserves captured timing.
- Request Free while a paid target is scheduled, or a paid schedule while cancellation is pending. Confirm cleanup and the new intent in one call without explicit resume.
- Confirm cleanup, then fail upgrade payment. Keep the source renewing without restoring withdrawn intent.
- Resume with sufficient returned Stripe state. Accept without a redundant fetch; reconcile an unknown result without creating another operation.
- Confirm target payment but not source cancellation during currency replacement. Keep local activation blocked under the original operation.

## Payment coverage evidence

Correlate Stripe's authoritative paid invoice outcome and applied terms with the intended Customer, operation, and service period.

### Agreed rule

Apply [[provider#Verification and uncertain outcomes|provider verification]] and [[subscriptions#Qualifying settlement|accepted provider payment outcomes]]. [[subscriptions#Accepted access|Subscriptions]] owns acceptance; [[subscriptions#Scheduled activation without grace|verified coverage]] owns access when confirmation is missing.

Verify the exact invoice's paid outcome and its scoped Customer, operation, Subscription, item, target Price, quantity, currency, and service period. Verify applied target terms separately. Stripe decides financial payment completion, including applied credits, discounts, manual marked-paid outcomes, and minimum-charge debt carry-forward. Do not reconstruct funding sources or audit tax and proration arithmetic.

Original-invoice correlation, applied-term checks, unpaid-source checks, and closure without activation require provider evidence.

For an immediate different-interval upgrade, retain the prepared source period and billing anchor unchanged for original-credit and operation correlation. Derive the new target coverage bounds from the original paid invoice's unique non-proration target line. Read all line pages. Select the intended Subscription, item, and Price before validating quantity, currency, and the ordered period; ambiguity blocks acceptance. Verify applied terms separately. Do not use the old source end, invoice summary period, or a later invoice as the target period.

For later-verified source coverage, verify current applied terms and qualifying service covering acceptance. Payment alone does not authorize changes to accepted reports. After expiry, [[subscriptions#Prospective coverage restoration|restore access prospectively]] even when invoice periods touch or overlap. Do not reconstruct historical continuity.

For renewal, retrieve the exact original invoice identified by the retained work and require its current paid outcome. Read all provider invoice-line pages. Do not substitute `latest_invoice`, current Subscription periods, or invoice-level summary periods.

First require exactly one non-proration line matching the retained Subscription, authoritative locally applied item, and Price. Do not filter by period, quantity, or continuity to hide another matching candidate. Then verify invoice ownership and payment. Verify the operation, applied terms, Product, quantity, and currency. Require a valid ordered service period. Derive both coverage bounds from that line.

Check the prepared source boundary where required for the original operation. Do not require historical continuity for current restoration. Revalidate local bindings, coverage eligibility, unchanged work, and claim ownership during acceptance. Do not require provider periods to match signed periods or require exactly one signed line. Retain no line snapshots, markers, history, or fingerprints. This adds no multi-item subscription semantics.

### Stripe behavior

Stripe's [ACH subscription guide](https://docs.stripe.com/billing/subscriptions/ach-debit?platform=web&payment-ui=stripe-hosted) explains that a subscription can become `active` while its initial payment is processing. ACH and its async Checkout notifications are outside the selected card-only scope; this provider example does not add support.

With [pending updates](https://docs.stripe.com/billing/subscriptions/pending-updates), payment and application of changed terms can complete separately. A paused-subscription resumption can apply an update without successful payment. Neither fact alone proves the full intended result.

[Customer invoice balance](https://docs.stripe.com/billing/customer/balance) adjustments differ from cash balances. Stripe can mark an invoice paid while moving a minimum-charge debt forward. This integration accepts that financial outcome, including externally marked-paid invoices, after exact correlation and applied-term verification.

### Acceptance examples

Use separate payment and terms evidence to test the acceptance gate.

- Receive Checkout completion without the intended invoice's paid outcome. Do not treat the returned interaction as accepted activation.
- Verify an invoice payment for a different Customer or target. Reject it as evidence for the intended change.
- Receive payment confirmation before the pending target terms are applied. Keep the two verification results distinct.
- Verify a paid invoice with credits or discounts. Accept its payment outcome without independently reconstructing funding; require the intended applied terms.
- Verify an externally marked-paid invoice or minimum-charge debt carry-forward. Accept Stripe's paid outcome when exact correlation and applied target terms are established.
- Delay renewal until `latest_invoice` or Subscription periods advance. Verify both bounds from the original invoice's complete lines; do not substitute the newer period.
- Find two matching non-proration lines, including one with invalid quantity or period. Reject ambiguity before validating either candidate; do not filter it away.

## Operation identity and correlation

Resolve remote actions and deliveries to their original local intent. Keep business-operation, Stripe-request, and delivery identities distinct.

### Agreed rule

[[subscriptions#Assignment identity|Subscriptions]] owns assignment identity. [[catalog#Purchase version selection|Catalog]] owns purchase version capture. [[purchases#Reentry and replay|Purchases]] owns purchase reentry.

[[storage#Purchase admission|Jazz purchase admission]] precedes Stripe subscription creation. [[subscriptions#Purchase occupancy|Logical-Plan occupancy]] applies across versions, Groups, and request keys.

### Stripe behavior

Stripe [metadata](https://docs.stripe.com/metadata) can carry application references, but related objects do not generally inherit them. An event's subscription ID therefore does not automatically identify the original Synza operation or exact Plan version.

### Acceptance examples

Use assignments that share a remote subscription to test correlation.

- Deliver an older invoice after the same Stripe subscription has moved to another local assignment. Resolve the invoice's intended operation and coverage, not merely the newest local row.
- Retry a paid scheduled-target replacement after its response is lost. Resolve the retained operation; do not create a second schedule or replace newer intent.

## Remote execution and local acceptance

Stripe execution and Jazz acceptance can finish differently. Retry and reconcile without duplicating effects or misclassifying uncertainty.

### Agreed rule

Follow [[storage#Jazz transaction acceptance|Jazz acceptance]], [[setupCustomer#Failure boundaries|local and remote boundaries]], and [[stripeExecution#Completion and recovery|completion correlation]]. These contracts do not define a distributed transaction.

[[stripeExecution#Completion and recovery#Catalog recovery limits|Catalog recovery limits]] govern interrupted publication. [[stripeSchema#Stripe tables#Retained request context|Stripe schema]] defines retained context on existing resource rows.

Use Stripe SDK network retries with `maxNetworkRetries: 3` under the original-request rules below.

POST uses the original action request identity as the Stripe idempotency key. Purchase actions use the [[stripeExecution#Completion and recovery|purchase-derived key]]; Catalog derives identity from claim and phase. Other actions retain identity where needed. The public purchase `requestKey` is not the provider key. GET and DELETE send no idempotency key.

Safe unfinished subscription retries across SDK calls or process restarts require original identity, destination, parameters, and retry origin. Derive Product and Price from the immutable verified version mapping. Keep frozen Checkout URLs, original upgrade proration and invoice, and retryable schedule source-phase inputs where needed.

Use the globally pinned API version. The admitting invocation owns the purchase-creation request; repeated calls recover provider resources. Incompatible-upgrade recovery remains unverified under the [[schema#Representation status#Embedded JSON encoding|fresh-store policy]].

If required facts are unavailable, reconcile them. Read-only consumers validate relevant native facts. Preserve frozen schedule phases until safe retirement. All mutable subscription actions share immutable requests. Purchase creation uses monotonic result bindings.

Limit unresolved API v1 POST retries to the first 24 hours with the original key and parameters, subject to the Catalog exception below. Restart does not reset that original window. After that, reconcile the outcome before repeating the operation. A key is not lasting evidence that the business operation completed.

Catalog checks the original cutoff before one SDK invocation per request step. It retains three SDK retries but does not enforce the cutoff before internal SDK attempts. It does not automatically resend an unresolved POST after that invocation. Unknown outcomes remain blocked for read-only reconciliation.

An internal Catalog retry can cross the cutoff after delayed persistence, authentication, transport work, or process suspension. If Stripe has removed the key, a duplicate Product or Price can result. This accepted limitation does not weaken Customer transport guarding or permit replacement requests after an unknown outcome.

For Customer operations, check the original cutoff at the transport boundary before each SDK POST attempt, including internal retries. A blocked attempt does not resolve any earlier attempt.

Purchase creation uses the same per-attempt transport guard. The guard bounds transport admission. Provider arrival, queued or in-flight work, clock faults, and delivery after key pruning remain external limits.

Customer profile snapshots and retry cutoffs stay invocation-local; no pending first-attempt, API-version, or recipe-version columns are required. UPDATE follows [[stripe#Customer lifecycle|best-effort synchronization]], without durable sender coordination. Unknown creation retains original evidence; known-Customer DELETE follows [[stripe#Customer lifecycle#Customer removal|removal rules]]. Safe same-key cross-call retries remain available where original parameters and required proof can be established.

[[stripeExecution#Processing and recovery decisions|Stripe execution]] owns processing claims and retry exhaustion. Claim ownership protects local acceptance, not Stripe mutations. Preserve the original operation and request context; lease expiry, interruption, or retry exhaustion does not prove remote failure or permit replacement effects.

### Stripe behavior

Stripe's [API error and idempotency contract](https://docs.stripe.com/error-low-level#idempotency) requires the same key and parameters when retrying an unresolved API v1 POST.

The globally pinned API version selects request semantics. API version selection is separate from Stripe's idempotency-key checks. Initial creation keeps one invocation-local request; no later invocation reconstructs it with changed builders or inputs.

Stripe retains API v1 keys for at least 24 hours and can remove them afterward.

A Stripe `500` can leave effects and remain cached under its idempotency key. A same-key `409` can mean another request is still executing. Neither status alone establishes a confirmed failure or permits creation with a new key. See [Stripe error handling](https://docs.stripe.com/error-low-level) and [idempotent requests](https://docs.stripe.com/api/idempotent_requests).

### Acceptance examples

Test remote uncertainty separately from confirmed local rejection.

- Stripe creates a Customer, Product, or Price but its response is lost. Recover the original creation result before another create attempt.
- A Jazz transaction reports a confirmed conflict after Stripe work succeeds. Reevaluate local acceptance without repeating the remote step.
- Jazz acceptance times out. Determine whether the original acceptance succeeded before reporting a final outcome or issuing replacement effects.
- A delayed completion arrives after another pending request was accepted. Match the original step; do not clear the newer request.

## Financial records and host interaction

Synchronize financial records and support the host's selected interactions. Portal capabilities do not select Synza's allowed billing transitions.

### Agreed rule

[[storage#Billing state|Storage]] owns core authority. [[billingReads#Financial reads|Financial reads]] and [[billingApi#Billing interaction results|interaction results]] own the public surface; [[openCustomerPortal|the portal journey]] owns entry-point sequencing.

Hosts can read basic invoice history and saved-payment-method summaries from Synza/Jazz without calling Stripe. Invoice payment allocations are not part of the public surface. [[stripeSchema#Stripe tables|Stripe schema]] records the selected fields and synchronization ownership.

[[stripeNotifications#Notifications and reconciliation|Notifications]] owns invoice lifecycle refresh. Local inspection shows the last accepted observation, not guaranteed current Stripe state. [[subscriptions#Qualifying settlement|Payment policy]] owns refund and dispute limits.

Use the merchant's default Stripe portal configuration. The host controls enabled portal features and payment-method settings within the selected card-only scope. Synza does not require a portal configuration ID, inspect feature settings at runtime, reject a configuration because of its feature choices, or rewrite merchant settings. This requires merchant portal setup, not automatic provisioning or new host infrastructure.

Enable only actions covered by Synza's external-change policy. Keep unsupported direct Plan edits disabled. Merchant configuration is an integration prerequisite, not permission to bypass verified local acceptance.

Provider-enabled subscription actions do not establish support for every resulting local transition. [[stripe#Subscription operations#External subscription changes|External-change mapping]] defines the supported observations. Warn that direct Plan edits can cause a billing/access mismatch. Observe provider changes through normal webhook processing; do not infer accepted assignments or access solely from portal navigation. The host does not implement provider-webhook synchronization or its business logic in application callbacks.

Use `paymentUrl` for new-purchase Checkout and `invoice.hostedUrl` for hosted payment continuation on existing subscriptions. Include the optional inline invoice and `requiredAction` metadata when available under [[billingApi#Billing interaction results|Host results]]. Hosted payment confirmation requires no Stripe.js integration. Continue payment on the existing invoice. Do not create another upgrade. Original-key reentry remains permitted. Missing usable continuation follows the agreed failure rules.

Portal card changes do not prove settlement or promise an immediate invoice retry. The host must keep portal and hosted-invoice payment options and effective defaults within the card-only scope; Checkout restrictions alone do not configure those pages. No direct financial-mutation API is added under [[billingReads#Financial reads|Billing reads]].

### Stripe behavior

Stripe portal capabilities do not define Synza acceptance policy.

[Portal sessions](https://docs.stripe.com/api/customer_portal/sessions/create?api-version=2026-10-28.endive) provide temporary URLs for a Stripe Customer. Omitting `configuration` selects the merchant default. [Portal configuration](https://docs.stripe.com/api/customer_portal/configurations/create?api-version=2026-10-28.endive) controls available actions and payment-method configuration.

[Portal limitations](https://docs.stripe.com/customer-management#limitations) restrict subscription updates and cancellation when an update is scheduled. This is not a blanket restriction on opening the portal or managing invoices and cards.

The [hosted invoice page](https://docs.stripe.com/billing/invoices/hosted) handles card authentication and payment, but its URL can be absent before finalization or expire later. An invoice can become unpayable before its link expires. A Customer's default method can also be offered even when excluded by invoice payment-method configuration. A URL or configuration flag alone is not proof of a payable invoice, card-only defaults, or settlement.

### Acceptance examples

Use portal and financial updates to test authorization and acceptance boundaries.

- Create a portal session for a resolved Customer. Return the [[billingApi#Client commands|agreed navigation result]] without treating session creation as a billing transition.
- Receive a payment-method update without a Plan change. Update the selected financial record, not a local assignment.
- Open a portal for a Customer with an attached schedule. Do not reject portal entry merely because Stripe restricts subscription changes there.
- Receive a required card-authentication action for scheduled activation. Return the existing invoice's usable hosted URL when available; keep access governed by verified coverage and target acceptance.
- Lose the portal-session response after local Customer setup was accepted. Report the unknown provider outcome without claiming local rollback or returning a fabricated URL.

## Implementation research

Establish these mappings against the selected API and SDK versions. Escalate only when a provider constraint changes an agreed outcome or host obligation.

| Area | Work to verify |
| --- | --- |
| Publication | Evidence for matching billing terms and complete mappings, including unchanged declarations. |
| Customer synchronization and removal | Field clearing, lifetime metadata ownership, best-effort profiles, concurrent association, uncertain creation, direct Customer deletion, and atomic local removal without reactivation. |
| Subscription operations | Verify Checkout, direct saved-card creation, pending updates, direct paid-target replacement, schedule release, cancellation clearing, one-call conversions, and cross-currency source cancellation. Preserve partial cleanup and returned-state evidence. Do not broaden payment methods. |
| Payment evidence | Customer, item, Price, invoice, payment, and period evidence for each operation, including interrupted states such as `past_due` and terminal unpaid Checkout. |
| Correlation | Associations and metadata needed to recover the original Customer, assignment, captured target, and operation. |
| Notifications | Verify durable facts, resource retrieval, and duplicate, delayed, and reordered processing for the selected event list. |
| Financial records | API mappings, pagination, non-regressing invoice lifecycle refresh, and the selected fields in [[stripeSchema#Stripe tables]]. |

[[stripeExecution|Stripe execution]] owns coordination and recovery design. [[stripeSchema#Stripe tables|Stripe schema]] owns records, fields, and encoding. Neither requires a new journal or coordination table by default.

### Cancellation-only pending update

Candidate only; not adopted. [Version-qualified Stripe documentation](https://docs.stripe.com/billing/subscriptions/pending-updates?api-version=2026-10-28.endive) supports a Price-changing pending update with `cancel_at_period_end: false`.

The candidate excludes attached schedules and arbitrary `cancel_at`. Stripe Node `23.2.0` exposes the fields; its generated API version, `2026-11-18.endive`, differs from [[stripe#Integration scope and API version|Synza's request pin]].

Server behavior is unverified. Current execution still clears cancellation before payment. Adoption requires approval.

## Related work

Business outcomes are agreed. Interface completion, technical evidence mappings, and implementation work remain with their owners.

- [[subscriptions|Subscriptions]] owns the agreed selection, resume, external-change, and late-coverage rules.
- [[purchases#Reentry and replay|Purchases]] defines purchase reentry. [[billingApi#Interface completion|Interface completion]] covers remaining public types and wiring; [[billingApi#Customer resolution|Customer resolution]] settles conflicting HTTP IDs.
- [[customers#Removal|Customers]] owns removal and local retention boundaries. [[customers#Public Customer ID|Customer identity]] owns public ID rules.

[[stripeExecution#Implementation work|Stripe execution]] owns implementation of agreed processing, recovery, and blocked-work diagnostics.
