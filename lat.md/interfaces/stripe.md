# Stripe integration

Configure Stripe for catalog publication, Customer synchronization, billing operations, and testing. [[webhook]] defines incoming events and local financial summaries.

## Contents

Use the supported configuration and verify provider facts before accepting billing changes.

- [Integration scope and API version](#integration-scope-and-api-version)
- [Provider boundary](#provider-boundary)
- [Configuration and preview](#configuration-and-preview)
- [Catalog publication](#catalog-publication)
  - [Interrupted push](#interrupted-push)
  - [Verification examples](#verification-examples)
- [Display metadata](#display-metadata)
- [Verification by operation](#verification-by-operation)
  - [Purchase payments](#purchase-payments)
  - [Lifecycle changes](#lifecycle-changes)
- [Subscription operations](#subscription-operations)
- [Operation identity and correlation](#operation-identity-and-correlation)
- [Remote execution and local acceptance](#remote-execution-and-local-acceptance)
- [Payment route selection](#payment-route-selection)
- [Currency changes](#currency-changes)
- [Customer synchronization](#customer-synchronization)
- [Customer deletion](#customer-deletion)
- [Billing portal](#billing-portal)
- [Test clocks](#test-clocks)
- [Provider references](#provider-references)

## Integration scope and API version

The host pairs each logical billing store with one stable Stripe account and environment. All runtimes sharing the store use that pairing. Changing it against existing billing data is unsupported.

Pin API requests and snapshot rendering to `2026-11-18.endive`. Do not infer the version from the SDK or follow later releases automatically. This pin does not prove SDK or live-provider compatibility.

Ordinary host-managed ingress uses one snapshot registration, configured signing secret, and route through `billing.handler(request)`. Build the public URL from an explicit deployed API origin and configured root, not request headers. Thin notifications are outside scope.

The host owns credentials and ordinary registration. [[cli#Listener configuration]] separately permits automatic management of a dedicated relay endpoint.

Stripe credentials scope API access. The host owns correct database/client pairing; credential rotation within that pairing is supported. Synza does not independently detect pairing mistakes or require account/mode fields or verification reads solely for that purpose.

Ordinary provider work uses the configured Stripe client. Resource ownership, operation correlation, signed-event authentication, relay authorization, and explicit test-only checks remain required. Synza manages billing resources, not merchant Stripe accounts.

Initial subscription execution supports `charge_automatically` and explicit Stripe `card` methods. Do not inherit Dashboard-enabled methods. `send_invoice`, non-card subscription initiation, and delayed subscription methods remain excluded.

## Provider boundary

An integration verifies provider facts; Synza decides local acceptance, lifecycle eligibility, and allowance consequences.

Verify the intended Customer, operation, terms, and required payment. A returned Subscription, active status, Checkout creation, or missing notification alone cannot prove activation. Distinguish verified facts, confirmed operation failure, and unknown outcomes.

Keep provider SDK fields out of domain policy. [[customer]], [[catalog]], [[subscription]], [[entitlement]], [[invoice]], and [[paymentMethod]] own business outcomes. [[subscription#Subscription results]] defines subscription results, not provider responses.

[[stripe#Customer synchronization]] and [[stripe#Customer deletion]] define Customer provider work. Removal contributes database-only acceptance after verification, not a public recovery workflow. [[customerLifecycle]] and [[storage]] define final atomic identity and ownership checks.

## Configuration and preview

Publication receives the host's declarations, configured currency, prepared billing storage, and the bound Stripe integration for paid work. One Stripe account and test/live destination per store remains supported integration scope.

Preview identifies the storage and destination, normalized proposed changes, retained versions, and known readiness or refusal reasons. It distinguishes accepted local evidence from a fresh provider verification; it does not promise remote-drift detection.

Catalog-only preview makes no catalog or Stripe writes. Storage preparation follows [[cli#Storage authorization and preview]].

The host approves mutation after preview; non-interactive invocation must carry explicit approval. Preview is not a reservation or readiness acceptance. Validate again before accepting changes.

That approval covers catalog mutation. [[cli#Non-interactive approval]] defines `--yes` scope; it is not mandatory for storage preparation or preview. Prior storage authorization follows [[cli#Storage authorization and preview]].

## Catalog publication

Versions can become ready independently. [[publishCatalog#Handle partial results and retry]] distinguishes the result of this `push` from [[catalog#Publish and update Plans#Purchase selection|stored readiness]].

[[catalog#Validate declarations]] owns declaration refusal. Invalid configuration or declarations cause clear refusal before catalog writes or Stripe mutation. Storage/schema preparation is a separate prerequisite, not proof of publication.

Free versions require no Stripe resources. Paid versions require an accepted mapping to a usable Product and Price through the configured Stripe client.

Stripe limits [recurring Prices](https://docs.stripe.com/api/prices/create) to three years. During declaration validation, require `intervalCount` of 1–36 for `month` or 1–3 for `year`.

Stripe's [minimum charge](https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts) depends on settlement currency and payment method. Do not apply a fixed minimum to catalog prices.

Verify Product identity and association, Product usability, active Price, normalized fixed amount, and currency. For recurring choices, match the declared interval and count; for one-time pricing, require a non-recurring Price. Accept only the supported per-unit shape, without tiers, quantity transforms, metered billing, or trial terms that change the offer.

Retain one verified mapping row per exact local version and selectable cycle. Subscription-specific payment proofs below do not define one-time fulfillment; [[purchase]] records that boundary.

Multiple local versions can share a verified Price when their provider billing terms match. Their inclusion terms and exact-version mappings remain distinct. Provider Price identity alone cannot select local terms.

An incompatible resource, unavailable required verification, conflicting mapping, or unsafe concurrent acceptance blocks new readiness. It does not revoke prior readiness. A provider success followed by uncertain local acceptance is not a confirmed failure and does not authorize rewriting accepted state.

Preserve ready versions and completed provider progress when another Plan fails. Identify accepted, failed, and uncertain versions explicitly; partial publication is not complete success.

### Interrupted push

Rerunning `push` can finish incomplete synchronization even when declarations are unchanged. This is part of publication, not a separate recovery command or operator workflow.

Check accepted mappings before continuing. Reuse matching resources or create missing ones. Verify logical Plan/Product identity and supported base terms through the configured client before accepting a mapping. Original-create metadata and exact display-name equality are not prerequisites.

Unused duplicate Prices may remain. Do not replace an accepted exact-version mapping, reinterpret captured purchases, or accept incomplete offers when verification is unavailable.

A rerun need not replay each original publication request. New attempts may use new request identities where duplicate-resource policy permits. Same-key retries keep identical parameters. A lost response alone does not prove noncreation.

[[catalogPublication#Continuation and concurrency]] owns shared Product coordination and atomic mapping acceptance.

### Verification examples

These examples cover resource verification and same-key retries inside `push`.

| Provider state or fault                                                                                         | Expected result                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inactive or incompatible Price, wrong Product identity, amount, currency, recurrence, or pricing shape          | Refuse each mismatch without accepting a mapping or readiness. A matching display name does not establish identity.                                                                        |
| Matching usable resources have different display names, no original-create metadata, or unused duplicate Prices | Accept only after Plan/Product identity and base-term verification through the configured client. Those differences alone do not block ordinary retry; unused duplicate Prices may remain. |
| Retry a catalog request with the same idempotency key                                                           | Keep identical parameters. A new attempt follows the resource-identity and duplicate-resource rules above.                                                                                 |
| Required evidence is unavailable or a late result arrives after accepted progress                               | Keep uncertainty explicit or recognize accepted state. Preserve independently ready versions; do not replace accepted mappings or report unverified complete success.                      |

## Display metadata

Product display-name synchronization is separate from commercial readiness. Names do not establish resource identity or immutable offer terms.

Name-only changes create no Plan version or replacement Price. Synchronization must respect provider coordination, but display-name equality is not required for mapping verification or an interrupted push.

Report display synchronization failures separately; do not treat them as missing commercial terms or silently replace an accepted mapping. This contract promises no latest-name ordering across hosts.

## Verification by operation

Verify the facts required for the intended operation. Payment, target application, lifecycle restrictions, and restoration need different evidence.

Publication verification follows [[stripe#Catalog publication]]. Downstream checks require exact Price identity and accepted exact-version mappings. Mapping preservation follows [[catalog#Publish and update Plans#Plan versions]].

For activation, verify Customer ownership, selected local version, bound Subscription, supported item, exact Price, quantity, and currency.

| Operation        | Required provider facts                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct Start     | The initial invoice belongs to the selected Customer and bound Subscription, is paid, and the selected target terms apply. Zero or credit-settled invoices can qualify. Return the known invoice or authentication action while payment remains incomplete. |
| Checkout Start   | Resolve the retained selection through the Session. Verify its Customer, linked Subscription, applied target terms, and `payment_status` of `paid` or `no_payment_required`. Browser return navigation is not evidence.                                     |
| Immediate Change | The selected update has applied successfully with no outstanding target `pending_update`. Invoice payment alone does not prove application. Later events can accept the retained target after checking current supported terms.                             |
| Scheduled Change | Verify the retained target's applied phase, boundary, and eligible subscription state.                                                                                                                                                                      |

Paid targets can have credits, discounts, or a different invoice total. Do not require catalog-total or collected-cash equality. Wrong ownership or target terms still refuse. Keep known Session, Subscription, and invoice links for attribution and customer interaction.

For a Customer without a cash balance, Stripe can mark a below-minimum invoice paid and carry the debt to the [invoice balance](https://docs.stripe.com/billing/customer/balance). A paid invoice does not prove cash collection.

Use Stripe-native calculation for [[subscription#Change a Plan#Change charging]]. Request and verify the selected billing-anchor behavior explicitly; provider billing modes can have different defaults. [[subscription#Change a Plan#Change timing]] defines timing defaults, overrides, and support limits.

### Purchase payments

Verify retained purchase terms and Stripe settlement before accepting a one-time purchase.

| Route          | Required provider facts                                                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct payment | The bound PaymentIntent belongs to the intended Customer, uses the captured currency and amount, is `succeeded`, and has `amount_received` equal to that amount.                                                  |
| Checkout       | The bound Session has `mode: "payment"`, the intended Customer and currency, `status: "complete"`, and `payment_status: "paid"` or `"no_payment_required"`. For `no_payment_required`, require `amount_total: 0`. |

For Checkout, retrieve all line items, including additional pages. Match the exact mapped Price, currency, and quantity; reject missing or extra items. Use Stripe's final total after its discounts and adjustments, not catalog-total equality. Verify linked PaymentIntent ownership when present.

When observed, record `PaymentIntent.amount_received`, preserving zero. A verified no-payment-required Checkout without a PaymentIntent records zero. Otherwise, leave the observed amount absent.

Processing, required authentication, pending capture, failure, and cancellation do not authorize grants. Continue the same payment under [[purchase#Handle uncertain payment]]. [[purchase#Accept payment]] owns atomic purchase acceptance and grants.

### Lifecycle changes

Verify current ownership and lifecycle facts before restricting or restoring an existing assignment. Target activation uses the operation-specific checks above.

For ordinary renewal, use [[subscription#Renewal and payment failure|accepted active status]], not the last paid invoice period as an access deadline. Stop eligibility on verified ineligible lifecycle changes and respect explicit End or replacement cutoffs.

An existing mapped assignment can qualify under [[subscription#Trial access]]. Verify `trialing` status, ownership, and matching assigned terms. `paused` grants no access and is not termination. Trial-to-paid conversion preserves accounting; it activates no new target and waives no target payment check.

For an already-bound subscription, resolve the unique accepted native owner through Subscription and Customer using the configured client. Missing mutable activation metadata must not suppress verified ineligibility, cutoff, or termination. An unknown or ambiguous owner permits no guessed effects or Customer creation.

| Change               | Required provider facts                                                                                                                                                                                                                                                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cancellation         | Use verified `cancel_at` when present, including when `cancel_at_period_end` is false. Otherwise, if `cancel_at_period_end` is true, use the applicable bound item's verified period end. Missing boundary evidence leaves the outcome unresolved; do not clear an accepted cutoff.                                                                 |
| Cancellation removal | Confirm no `cancel_at` and no period-end cancellation from current scoped facts. A false `cancel_at_period_end` alone does not prove removal. Preserve later intent and successor checks.                                                                                                                                                           |
| Restriction          | Verify the scoped owner, identity, original assignment, successor, and current restrictive facts. Unchanged commercial terms and absence of pending updates are not required. Preserve local acceptance checks.                                                                                                                                     |
| Restoration          | Verify the same accepted assignment using its version mapping and current Subscription with complete item observations. Match the bound item, exact Price ID, quantity, currency, `active` or `trialing` status, local cutoffs, and successor. Complete paginated items when necessary. Preserve consumption and clocks; grant no Fresh allowances. |

Restoration needs no renewal invoice, event history, separate Price GET, or repeated publication validation. Native ownership alone does not restore access or activate a target. External Plan changes are not imported. Payment confirmation does not grant new allowances.

[[subscription#Cancel and move to Free]] defines cutoff and termination effects; [[subscription#Resume]] defines accounting preservation. [[webhookProcessing#Concurrency and ordering]] protects current intent and successors. [[webhook#Supported events]] and [[webhook#Failure results]] define event coverage and actionable failures.

## Subscription operations

Execute the requested action through Stripe. [[subscription]] defines timing, charging, and local acceptance.

Paid Start creates the selected exact version for the owned Stripe Customer through the route below.

Direct Start returns the initial payment outcome, invoice, and available authentication action. Checkout Start returns navigation. Apply [[stripe#Verification by operation]] before local activation.

For a supported immediate same-currency paid Change, use pending-update behavior and Stripe-native charging under [[subscription#Change a Plan#Change charging]]. Accept the local replacement only after the target applies.

```text
Retain the exact pending target; preserve the source and balances
  -> request the Stripe pending update
  -> verify required payment and applied target terms
  -> atomically end the source, activate the target, and grant once
```

For this Change, command results, `invoice.paid`, `customer.subscription.updated`, and `customer.subscription.pending_update_applied` use the same verification and acceptance path. Sufficient command results allow immediate acceptance; do not wait for a webhook. Events need not arrive in order.

On `customer.subscription.pending_update_expired`, verify expiry and activation eligibility before closing the pending target. Pending or failed activation preserves source accounting; source access still follows its existing eligibility and cutoffs.

Supported future paid Changes use a Subscription Schedule. Paid-to-Free changes confirm cancellation and retain the Free selection; activation follows [[subscription#Replace a scheduled change#Scheduled activation]].

Before a new Change, release an existing Synza-owned schedule and clear its local future selection. Establish the new immediate update or schedule afterward. Do not release or import externally authored schedules.

[[subscription#Replace a scheduled change]] defines the partial outcome if the new Change fails.

Pending End blocks a distinct-Plan Change under [[subscription#Change a Plan#Change with pending End]]. Refuse before requesting a target update, schedule, or cancellation change. Resume is a separate action.

Verify Resume clearance under [[stripe#Verification by operation#Lifecycle changes]] before a subsequent Change.

Resume verifies current supported schedule/cancellation state without changing the assignment, version, consumption, or allowance clocks. Sufficient authenticated response evidence needs no redundant fetch.

Unsupported external Price replacements and externally authored future phases are not imported or automatically corrected. They do not suppress independently verified restrictive lifecycle facts. Currency changes use [[stripe#Currency changes]], not overlapping subscriptions.

## Operation identity and correlation

Selection identity, provider resource identity, and event delivery identity serve different purposes.

Keep the local selection for direct payment, Checkout, and activation under [[subscription#New subscriptions#Plan selection]]. End and Resume use the existing assignment.

A Stripe Subscription can span local assignment replacements. Keep current-assignment, scheduled-selection, and pending-target links distinct. Known Session and invoice links preserve attribution when those links advance.

Resolve attribution through retained links or Stripe-native references and selection correlation. These rules select no additional correlation table.

Create the local Stripe Subscription row before dispatch; its external Subscription ID can be absent. Keep the row across replacements and retain its last paid assignment link after access ends. Free activation does not replace that paid assignment link.

Set selection correlation on relevant provider objects; related objects need not inherit it. Metadata locates a selection but does not replace ownership, applied-term checks, or once-only local activation.

An older invoice can belong to an earlier assignment on the same provider Subscription. Local acceptance must still match the Customer, selected target, and source, and preserve any successor. Price alone cannot identify a local version or authorize version migration.

Use the native `synza_subscription.id` for a subscription selection and `synza_purchase.id` for a purchase. Accept local preparation before dispatch. For Checkout, resolve the local identity according to the verified Session mode.

| Operation                              | Stripe object                       | Correlation field                | Write boundary                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Direct Start                           | Subscription                        | `metadata.synza_subscription_id` | Set the selection ID when creating the Subscription.                                                                                                                                       |
| Checkout Start                         | Session                             | `client_reference_id`            | Set the selection ID when creating the Session.                                                                                                                                            |
| Checkout Start                         | Created Subscription                | `metadata.synza_subscription_id` | Supply the same ID through `subscription_data.metadata` in that Session creation request. Session metadata is not inherited.                                                               |
| Immediate paid Change                  | Subscription                        | `metadata.synza_subscription_id` | Send the target selection ID in the same [pending update](https://docs.stripe.com/billing/subscriptions/pending-updates) as the item change.                                               |
| Scheduled paid Change                  | Target Schedule phase               | `metadata.synza_subscription_id` | Set the target selection ID in [phase metadata](https://docs.stripe.com/billing/subscriptions/subscription-schedules#use-phase-metadata) when writing the phase, not on the current phase. |
| Purchase through Checkout payment mode | Session                             | `client_reference_id`            | Set the purchase ID when creating the Session, after local preparation is accepted.                                                                                                        |
| Purchase through Checkout payment mode | Created PaymentIntent, when present | `metadata.synza_purchase_id`     | Supply the same ID through `payment_intent_data.metadata` in that Session creation request.                                                                                                |
| Direct purchase                        | PaymentIntent                       | `metadata.synza_purchase_id`     | Set the purchase ID when creating the payment, after local preparation is accepted.                                                                                                        |

Resolve local identity only for work that needs it. [[invoice#Synchronize invoice observations]] does not require selection attribution.

| Resource                  | Resolve through                            | Local identity evidence                                                                                                         |
| ------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Subscription-mode Session | `subscription`, `invoice`                  | `client_reference_id` or a retained local Session link.                                                                         |
| Subscription              | Accepted local Stripe Subscription mapping | Current native binding; `metadata.synza_subscription_id` locates a selection, not necessarily the initial or active assignment. |
| Invoice                   | `parent.subscription_details.subscription` | Retained invoice link or finalized `parent.subscription_details.metadata.synza_subscription_id`.                                |
| Payment-mode Session      | `payment_intent`                           | `client_reference_id` or a retained local Session link.                                                                         |
| PaymentIntent             | Session query by `payment_intent`          | `metadata.synza_purchase_id`, the linked Session reference, or a retained local payment link.                                   |

Finalized invoice Subscription metadata is a historical snapshot. Draft metadata is not immutable. Subscription invoice-line metadata can reflect current Subscription metadata; do not use it as historical selection evidence.

If the Session ID is unknown, use scoped, paginated Session queries by Subscription, PaymentIntent, or Customer and match the local reference. Stripe provides no direct `client_reference_id` filter. No match does not prove noncreation or failure.

Missing, conflicting, or ambiguous attribution leaves assignment activation or purchase fulfillment unresolved. Do not reattribute older payments from current pointers. Missing activation correlation must not suppress [[stripe#Verification by operation#Lifecycle changes|verified restrictions]] on an already-bound assignment.

Purchase references locate the retained purchase; they do not prove fulfillment eligibility. Verify Customer ownership, captured terms, and payment under [[purchase]]. These reference fields do not select payment routes or fulfillment evidence.

An event can prompt verification without identifying the payment for a Change. Keep [[invoice#Synchronize invoice observations|invoice display]] separate from [[stripe#Verification by operation|target activation]].

| Observation                                                                                                            | Required outcome                                                                     |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A proration invoice is paid before the Change response arrives. The update is still pending.                           | Keep the source and its balances. Payment alone grants no target access.             |
| The target applies before the response arrives. A webhook accepts it. The Customer spends 10 of 100 units.             | The late response leaves 90 units. Record no second replacement activity.            |
| A delayed invoice names an earlier assignment. The same Stripe Subscription now has a successor and no pending Change. | Keep the original attribution. A valid display update does not change the successor. |
| Activation metadata is missing. The bound assignment is now verified as `unpaid`.                                      | Stop its eligibility. Do not infer termination or activate a replacement.            |

Do not assume a proration invoice captured the pending target's metadata. Retain verified invoice links when available. If the snapshot identifies only the source, do not use it as proof of target payment. A later metadata update cannot repair the snapshot.

Provider fields: [Session](https://docs.stripe.com/api/checkout/sessions/object?api-version=2026-11-18.endive), [Invoice](https://docs.stripe.com/api/invoices/object?api-version=2026-11-18.endive), and [metadata copying](https://docs.stripe.com/metadata#copy-metadata-to-another-object).

## Remote execution and local acceptance

Stripe work and Jazz acceptance are not one distributed transaction.

New catalog attempts follow [[stripe#Catalog publication#Interrupted push]]. Customer creation follows [[stripe#Customer synchronization]]. Subscription commands use bounded SDK retries within the call.

A lost response does not establish remote failure.

Subscription Start or a one-time purchase can stop after local preparation but before dispatch. If Synza cannot tell whether it sent the request, the operation can remain unresolved indefinitely. A missing Stripe ID does not authorize another payment.

SDK POST retries keep the same key and parameters. GET and DELETE use no POST idempotency key.

Portal-session SDK retries also preserve the destination and original retry window. [[openCustomerPortal#Failures and retries]] owns uncertainty and another explicit Open.

Inspect current provider state before repeating uncertain payment work under [[subscription#Pending payments and unknown outcomes]] or [[purchase#Handle uncertain payment]].

After a known provider success and confirmed local conflict, reevaluate local acceptance without repeating the remote step. A local failure does not roll back Stripe. A delayed result must not overwrite a successor or repeat allowance effects.

Provider errors and interruption do not prove cancellation or rollback.

Current verified state can satisfy End or Resume without another mutation. Preserve assignment accounting, current intent, and successors.

[[webhook#Duplicates, ordering, and retries]] defines receipt redelivery.

## Payment route selection

Paid subscription Start and one-time purchases support direct payment and Checkout. `forceCheckout` defaults to `false`.

Leave purchase payment-method, capture, and discount configuration to Stripe. Synza adds no configuration switches for them.

Use Checkout when `forceCheckout` is true. Otherwise, pay directly when the Stripe Customer has a supported default card in `invoice_settings.default_payment_method`; use Checkout when none exists.

For subscription Start and one-time purchases, accept the route (`direct` or `checkout`) locally before dispatch. Keep it with the selection or purchase even if Stripe returns no resource ID. Changes to the default card or `forceCheckout` do not change that route.

The retained route proves neither dispatch nor payment. It does not authorize a retry.

Verify card ownership and type through Stripe, not local display summaries. Keep known Subscription, invoice, Checkout Session, and payment links with their selection or purchase.

Require approved `successUrl` and `cancelUrl` before creating Checkout. Direct payment requires no Checkout destinations. Supplied destinations still follow [[billingApi#Return destinations]].

If direct payment needs authentication or remains incomplete, return its known invoice or action. Continue that payment rather than creating another purchase or switching to a new Checkout.

[[purchase#Accept payment]] owns one-time payment acceptance; subscription payment proofs do not replace it. [[purchase#Host responsibilities]] owns unattended-purchase authorization. Card availability alone proves no consent.

| Scenario                                                                            | Required observation                                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A cached default disagrees with Stripe during direct Start or Change                | Use verified provider facts, not the cache. Select the supported Start route under [[stripe#Payment route selection]].                                                                       |
| The bound PaymentIntent requires Stripe SDK authentication and no hosted URL exists | Return `interaction_required` with the usable action under [[billingApi#Shared representations]]. If no usable continuation exists, return `PAYMENT_REQUIRED`. Do not start another payment. |

## Currency changes

[[subscription#Change currency]] uses ordinary End, then Start on the same Stripe Customer.

Stripe does not allow active subscriptions in different currencies on one Customer. Check all subscriptions on that Customer. Do not create another Customer to bypass a conflict.

Optional setup-mode Checkout can save a suitable method before End. Setup neither creates the target subscription nor guarantees later payment or authentication success.

## Customer synchronization

Synchronization updates the recorded Stripe Customer; profile changes preserve its association. If no Stripe Customer ID is recorded, create one with the accepted profile, metadata, and native Customer correlation.

- Use bounded [[stripe#Remote execution and local acceptance|SDK retries]] within the call.
- If the SDK fails to create or update a Customer, report `OUTCOME_UNKNOWN` and retain the provider error. A failed retry does not rule out earlier success.
- A later call may attempt creation again when no association was saved. Interruption or concurrent calls can leave extra Stripe Customers.
- Verify exclusive ownership before binding. Atomically recheck that the native Customer exists. Keep an already accepted association; a competing result must not replace it or become a payment target.
- Explicit [[simulation|billing simulation]] supplies `test_clock` under [[stripe#Test clocks]].
- Report synchronization errors without rolling back the accepted local profile.

Reserve `synza_` metadata keys for internal correlation. Reject host collisions at the adapter boundary before provider mutation, without invalidating accepted provider-independent local Save.

Send metadata using Stripe's merge semantics. Supplied entries update remote keys; empty string values remove those keys. Omitted keys and an empty map remove nothing. Preserve unrelated remote metadata and internal references.

Local metadata replacement does not imply remote replacement.

Every explicit synchronization sends the accepted profile fields and metadata entries. Provider-limit errors remain visible; concurrent updates need not arrive in local acceptance order.

Optional observed Stripe email and name support diagnosis. They do not replace the host profile or suppress synchronization.

## Customer deletion

Delete the recorded Stripe Customer through the configured client. Send no CREATE or profile UPDATE. [[customerLifecycle#Delete acceptance]] owns final local acceptance.

Confirm deletion of the recorded Stripe Customer. If DELETE fails, retrieve the same Customer. Report `OUTCOME_UNKNOWN` unless deletion or absence is verified. Deletion cancels active subscriptions.

The Stripe Customer must belong exclusively to its Synza billing owner. During cleanup, Synza sends no request to create, pay, or void an invoice or to issue a refund. [[customer#Delete a Customer]] owns other limits.

## Billing portal

The host owns portal configuration. Stripe applies its settings; Synza synchronizes supported billing changes.

Use Stripe's default portal configuration. The host maintains compatible settings. Unsupported portal actions can change Stripe billing without updating Synza assignments; the host owns that configuration risk.

| Capability               | Supported scope                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invoices                 | Viewing and payment. Local display follows [[invoice#Synchronize invoice observations]].                                                                                                                          |
| Payment methods          | Management within existing supported flows; method updates alone prove no settlement.                                                                                                                             |
| Cancellation             | Period-end cancellation and supported cancellation removal under [[subscription#Cancel and move to Free]] and [[subscription#Resume]].                                                                            |
| Promotions and retention | Coupon-only discounts: no change to Price, quantity, billing interval, anchor, or accepted future intent. A discount grants no access or allowances by itself.                                                    |
| Billing details          | Stripe-side edits, including email and name. No reverse synchronization into Synza, host identity change, or authorization change. Later host-requested profile synchronization may overwrite overlapping fields. |

Plan, Price, quantity, pause, external future-Plan changes, billing-anchor reset, and immediate-cancellation financial treatment are outside the supported scope.

At admission, verify that the active Customer has an exclusively owned Stripe association. Reuse a valid association without a profile UPDATE or fresh Customer retrieval solely for this check. Missing or uncertain creation follows [[stripe#Customer synchronization]].

Create the session for the associated Customer and approved return destination, then return the SDK's `session.url`. [[openCustomerPortal]] owns independent sessions and retries.

## Test clocks

[[simulation|Billing simulation]] owns the test workflow, accepted billing time, and continuation. This section defines Stripe-specific integration details.

Create a clock for the new test Customer and pass its ID as `test_clock`. SDK retries keep that clock. [[stripe#Customer synchronization]] governs creation retries and later calls.

Stripe advancement is asynchronous and forward-only, within provider step limits. `ready` confirms provider progression; `internal_failure` prevents further advancement. Clock polling needs no clock-specific webhook.

Disclose clock expiry and destructive deletion: deleting a clock deletes its associated test Customers and cancels their subscriptions. [[stripe#Provider references]] records provider constraints and evidence limits.

## Provider references

Reuse these sourced provider records before external research. They distinguish Stripe constraints, facts, and guidance from the linked Synza decisions.

**Constraint** means a provider restriction. **Fact** describes provider behavior or field meaning. **Guidance** recommends integration behavior; it does not by itself select a Synza business policy.

[[stripe#Integration scope and API version]] specifies the API v1 request pin. The [lockfile](../../pnpm-lock.yaml) records Stripe SDK `23.3.0`. Neither determines the version of every source page.

All records are documentation evidence, not live-provider tests. Narrative guides are not version-pinned. API references can show a newer default version; check the request pin when field-level behavior matters. Todo owns implementation and verification results.

| Stripe statement                                                                                                                                                                                                     | Type             | Applicability                                                      | Authoritative source                                                                                                                                                                                            | Synza decision                                                                                       | Evidence limit                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API v1 idempotent retries must preserve parameters. A retained key replays the saved result, including a `500` response after execution begins.                                                                      | Constraint; fact | API v1 mutations using idempotency keys                            | [Idempotent requests](https://docs.stripe.com/api/idempotent_requests)                                                                                                                                          | [[stripe#Remote execution and local acceptance]]                                                     | Not API v2 semantics. Validation or concurrent-execution rejection can occur before a result is saved.                                                                                                    |
| Check Checkout payment status before fulfillment, and fulfill once even under concurrent calls. Completion alone is not universal payment proof.                                                                     | Guidance         | Checkout fulfillment, including delayed payment methods            | [Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment?ui=full-page)                                                                                                                               | [[subscription#New subscriptions#Activation]]                                                        | This does not approve additional payment methods or prescribe Synza's local transaction/schema design.                                                                                                    |
| Subscription updates support `metadata` with pending updates. A populated `pending_update` means the change has not applied.                                                                                         | Fact             | Update Subscription, not Update Subscription Item                  | [Pending updates](https://docs.stripe.com/billing/subscriptions/pending-updates)                                                                                                                                | [[stripe#Verification by operation#Lifecycle changes]]                                               | Payment alone does not prove application. No live-provider check.                                                                                                                                         |
| Proration can credit unused service. Stripe's calculation assumes previous invoices will be paid and can therefore credit unpaid time.                                                                               | Fact             | Subscription changes using prorations                              | [Prorations](https://docs.stripe.com/billing/subscriptions/prorations)                                                                                                                                          | [[subscription#Change a Plan#Change charging]], [[stripe#Verification by operation]]                 | A credit is not an automatic cash refund. Provider calculation does not select Synza's Change timing or unpaid-source policy.                                                                             |
| A Price's billing period combines `interval` and `interval_count`. When the recurring interval changes, classic billing resets the anchor by default. Flexible billing preserves it by default.                      | Fact             | Subscription updates                                               | [Change prices](https://docs.stripe.com/billing/subscriptions/change-price#billing-periods), [Billing modes](https://docs.stripe.com/billing/subscriptions/billing-mode/compare#reset-the-billing-cycle-anchor) | [[subscription#Change a Plan#Change charging]], [[stripe#Verification by operation]]                 | Guide evidence only. Verify the requested anchor under the pinned API version.                                                                                                                            |
| `active` need not mean all invoices are paid. Finalization failure can leave status active. `unpaid` is not cancellation. Handle payment failure, authentication, and finalization failure.                          | Fact; guidance   | Subscription and invoice lifecycle observations                    | [Subscription events](https://docs.stripe.com/billing/subscriptions/webhooks)                                                                                                                                   | [[subscription#Renewal and payment failure]], [[stripe#Verification by operation#Lifecycle changes]] | Stripe does not select Synza's access, allowance, Free-fallback, or trial policy.                                                                                                                         |
| Conflicting subscriptions must be canceled before creating a subscription in another currency. One Customer cannot have active subscriptions in different currencies.                                                | Constraint       | API v1 Customer subscription currency changes, across Synza Groups | [Multi-currency customers](https://docs.stripe.com/invoicing/multi-currency-customers)                                                                                                                          | [[stripe#Currency changes]]                                                                          | No documented atomic swap or overlap exception is established here. Ordinary End → Start is Synza's compatible choice, not a mandated public API.                                                         |
| Period-end cancellation does not terminate the subscription immediately. A canceled subscription cannot be reactivated.                                                                                              | Fact; constraint | Pending cancellation versus completed cancellation                 | [Cancel subscriptions](https://docs.stripe.com/billing/subscriptions/cancel)                                                                                                                                    | [[subscription#Cancel and move to Free]], [[subscription#Resume]]                                    | Cancellation alone does not establish refunds, debt settlement, or erasure of pending invoice items.                                                                                                      |
| Setup-mode Checkout can attach a reusable method to an existing Customer without buying the target subscription.                                                                                                     | Fact             | Checkout `mode=setup`; suitable methods and currency               | [Save and reuse](https://docs.stripe.com/payments/checkout/save-and-reuse?payment-ui=stripe-hosted)                                                                                                             | [[stripe#Currency changes]]                                                                          | Setup does not guarantee later payment or eliminate possible authentication. Optional preparation is not target activation.                                                                               |
| Webhook delivery can repeat or arrive out of order. Verify signatures and handle duplicate delivery without relying on event order.                                                                                  | Fact; guidance   | Stripe webhook delivery                                            | [Webhooks](https://docs.stripe.com/webhooks)                                                                                                                                                                    | [[stripe#Verification by operation#Lifecycle changes]]                                               | Event-receipt deduplication alone does not prevent duplicate purchases across separate caller requests. Stripe does not require a particular inbox or worker design.                                      |
| Signature verification covers the exact body and signed timestamp. Stripe generates a new signature and timestamp for each delivery attempt.                                                                         | Fact; guidance   | Stripe webhook authentication and replay protection                | [Signature verification](https://docs.stripe.com/webhooks#verify-events), [Replay protection](https://docs.stripe.com/webhooks#preventing-replay-attacks)                                                       | [[webhookDelivery#Stored delivery authentication]]                                                   | Fresh Synza transport signing is not a Stripe retry or independent proof of Stripe origin. Relay trust and evidence protection are Synza requirements.                                                    |
| Persist the original key across calls/restarts. Limit unresolved API v1 mutation retries to the original 24-hour window; then reconcile rather than retry with an old or new key.                                    | Guidance         | API v1 uncertain mutation outcomes and network failures            | [Error handling](https://docs.stripe.com/error-low-level#post-requests)                                                                                                                                         | [[stripe#Remote execution and local acceptance]], [[stripe#Customer synchronization]]                | SDK retries within a call follow key safety. Inspect provider state before repeating an uncertain purchase; manual correction can be required.                                                            |
| Customer deletion immediately cancels active subscriptions. A deleted Customer remains retrievable with deletion evidence.                                                                                           | Fact             | API v1 Customer deletion                                           | [Delete a Customer](https://docs.stripe.com/api/customers/delete)                                                                                                                                               | [[stripe#Customer deletion]]                                                                         | Retrievability proves neither resumability, unchanged analytics, physical erasure, nor a refund. It selects no Synza activity-retention period.                                                           |
| A portal session uses the default configuration when configuration is omitted.                                                                                                                                       | Fact             | API v1 portal sessions                                             | [Create a portal session](https://docs.stripe.com/api/customer_portal/sessions/create)                                                                                                                          | [[stripe#Billing portal]]                                                                            | No live portal verification.                                                                                                                                                                              |
| Updating discounts alone creates no prorations or invoice. Combined billable-term changes can create prorations.                                                                                                     | Fact             | Subscription-level discount updates                                | [Discount updates](https://docs.stripe.com/billing/subscriptions/discounts)                                                                                                                                     | [[stripe#Billing portal]]                                                                            | Documentation evidence, not pinned-version portal or retention testing. This does not authorize changes to accepted future intent.                                                                        |
| Test clocks advance only forward, within provider step limits. Advance starts asynchronous work; `ready` confirms provider progression, and `internal_failure` prevents further advancement.                         | Constraint; fact | API v1 test clocks                                                 | [Advance](https://docs.stripe.com/api/test_clocks/advance?api-version=2026-11-18.endive), [Clock state](https://docs.stripe.com/api/test_clocks/object?api-version=2026-11-18.endive)                           | [[simulation]]                                                                                       | No live-provider check. Readiness does not prove local webhook or business completion.                                                                                                                    |
| A new Customer can be associated with a clock. Existing-Customer attachment has restrictions and is irreversible. Clocks expire; deleting a clock deletes associated test Customers and cancels their subscriptions. | Constraint; fact | Test-clock fixtures and lifecycle                                  | [Advanced usage](https://docs.stripe.com/billing/testing/test-clocks/api-advanced-usage), [Create](https://docs.stripe.com/api/test_clocks/create?api-version=2026-11-18.endive)                                | [[simulation]]                                                                                       | Existing-Customer attachment and shared-clock fixtures are outside Synza's reviewed scope. Documentation does not establish installed-SDK or runtime compatibility.                                       |
| Subscription-item change datasets expose timestamps, currency, MRR changes, and change types.                                                                                                                        | Fact             | Stripe Data historical reporting dataset                           | [Subscription-item change events](https://docs.stripe.com/stripe-data/query-billing-data#subscription-item-change-events)                                                                                       | [[activity#Scope]]                                                                                   | A dataset does not select a Synza capture API or event-sourced engine. Stripe's private dashboard implementation was not inspected.                                                                       |
| Billing analytics provides historical MRR, subscriber changes, churn, retention, and selected drill-downs.                                                                                                           | Fact             | Stripe Billing analytics                                           | [Billing analytics](https://docs.stripe.com/billing/subscriptions/analytics)                                                                                                                                    | [[activity#Scope]]                                                                                   | Synza excludes these financial-growth reports. Provider metric definitions need not match local lifecycle meanings. Documentation establishes no private storage design or integration-pin compatibility. |
| A trial can end in cancellation or pause. Corresponding subscription events report the change.                                                                                                                       | Fact; guidance   | Mapped subscription trial lifecycle                                | [Free trials](https://docs.stripe.com/billing/subscriptions/trials/free-trials)                                                                                                                                 | [[subscription#Trial access]], [[webhook#Supported events]]                                          | No live-provider test; no trial-creation API is selected.                                                                                                                                                 |

Reuse a record when its scope matches the task. Recheck affected evidence when the API pin, SDK, payment flow, or relevant account configuration changes, or when observed behavior conflicts with it. Research missing or uncertain details; do not repeat every lookup for each task.

Keep provider statements here and Synza policies in their linked owners. A source update does not approve a contract change. Record remaining compatibility uncertainty rather than inferring support.
