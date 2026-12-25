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
  - [Invoice evidence](#invoice-evidence)
  - [Purchase payments](#purchase-payments)
  - [Lifecycle changes](#lifecycle-changes)
- [Subscription operations](#subscription-operations)
- [Operation identity and correlation](#operation-identity-and-correlation)
- [Remote execution and local acceptance](#remote-execution-and-local-acceptance)
- [Manage saved cards](#manage-saved-cards)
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

Direct Start restricts the Subscription to cards. Stripe applies that restriction to renewal and recovery invoices too. This is an integration limitation, not a commercial requirement. Stripe owns individual payment preferences. Do not set or automatically save a Subscription default or remove the type restriction after creation.

## Provider boundary

An integration verifies provider facts; Synza decides local acceptance, lifecycle eligibility, and allowance consequences.

| Responsibility | Question |
| --- | --- |
| Binding | Which provider resources belong to the original Customer and operation? |
| Execution | Which authorized request was sent? What remains uncertain? |
| Observation | Which applied terms, payment and lifecycle facts can Stripe verify? |
| Reconciliation | What can the integration confirm, rule out or leave unresolved against the original obligation? |

Verify the intended Customer, operation, terms and required payment. A returned Subscription, active status, Checkout creation or missing notification alone cannot prove activation. Unknown execution is not confirmed failure.

Keep provider SDK fields out of domain policy. [[domain#Responsibility map]] identifies the owner of each business outcome. [[subscription#Subscription results]] defines subscription results, not provider responses.

[[stripe#Customer synchronization]] and [[stripe#Customer deletion]] define Customer provider work. Removal contributes database-only acceptance after verification, not a public recovery workflow. [[customerLifecycle]] and [[storage]] define final atomic identity and ownership checks.

## Configuration and preview

Use one Stripe account and test/live destination per billing store. Identify that destination in the [[publishCatalog#Before push|publication preview]]. Local readiness does not guarantee availability in Stripe.

## Catalog publication

The Stripe integration maps each paid choice to a fixed per-unit Price under [[catalogPublication#Acceptance boundaries]].

Stripe limits [recurring Prices](https://docs.stripe.com/api/prices/create) to three years. During declaration validation, require `intervalCount` of 1–36 for `month` or 1–3 for `year`.

Stripe's [minimum charge](https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts) depends on settlement currency and payment method. Do not apply a fixed minimum to catalog prices.

| Accepted state for this logical Plan     | Stripe action                                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact version and choice already mapped  | Trust the mapping without fetching the Price.                                                                                                         |
| Preceding version has a compatible Price | Reuse it under the same Product for the same amount, currency and billing terms: one-time, or the same recurring interval and count.                  |
| No compatible Price                      | Use the version's established Product, else the preceding version's Product if available. Create missing resources. Never identify a Product by name. |

Trust successful creation for the requested terms. Require the returned ID. Publication does not verify payment. See [[stripe#Verification by operation]].

### Interrupted push

Follow [[catalogPublication#Continuation and concurrency]]. A lost response does not prove noncreation. A new attempt can use a new request identity. Interrupted or competing attempts can leave unused Products or Prices.

### Verification examples

These examples cover mapping acceptance and retries inside `push`.

| Provider state or fault                                               | Expected result                                                                    |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| An accepted Price was archived in Stripe                              | Keep its mapping. Checkout can fail despite local readiness.                       |
| Stripe returns a Price ID without echoing the terms                   | Accept the ID for the requested version and cycle if local acceptance succeeds.    |
| Retry with the same idempotency key                                   | Keep identical parameters.                                                         |
| A create response is lost or arrives after another publisher succeeds | Report uncertainty or recognize accepted state. Never overwrite accepted mappings. |

## Display metadata

Product names are best effort. Apply declared name changes when known. Unchanged publication need not send a rename. Do not add state or coordination solely to detect changes, repair external edits or order competing names.

Report display failures under [[publishCatalog#Handle partial results and retry]]. Never replace a Price to rename a Product.

## Verification by operation

Verify only the facts required for the decision. Payment, target application and existing eligibility need different evidence.

Publication follows [[stripe#Catalog publication]]. Downstream checks require exact Price identity and accepted exact-version mappings. Mapping preservation follows [[catalog#Publish and update Plans#Plan versions]].

For activation, verify Customer ownership, selected local version, Subscription identity, supported item, exact Price, quantity, and actual Subscription currency. Trust the mapped Price for its fixed amount, base currency, and recurring terms. Do not fetch or revalidate those fields.

Use an authenticated response or verified [event snapshot](https://docs.stripe.com/api/events/object) when sufficient. Retrieve only missing or stale facts. A snapshot preserves historical evidence, not necessarily current eligibility, intent or payment continuation.

| Operation        | Required provider facts                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct Start     | The initial invoice belongs to the selected Customer and bound Subscription, is paid, and the selected target terms apply. Zero or credit-settled invoices can qualify. Return the known invoice or authentication action while payment remains incomplete. |
| Checkout Start   | Verify the completed Session, selection, Customer, linked Subscription, applied target terms, and `payment_status` of `paid` or `no_payment_required`. Neither browser return nor invoice payment substitutes for Session settlement.                       |
| Immediate Change | The selected update has applied successfully with no outstanding target `pending_update`. Invoice payment alone does not prove application. Later events can accept the retained target after checking current supported terms.                             |
| Scheduled Change | Verify the retained target's applied phase, boundary, and eligible subscription state.                                                                                                                                                                      |

For immediate Change, verified application of the correlated `pending_if_incomplete` update is sufficient payment evidence where Stripe guarantees it. No separate Invoice read is required for that decision. Do not infer settlement from the latest Invoice or application from absence of `pending_update`. The update could have expired.

For Direct Start, keep the verified Subscription link if the creation Invoice read fails. Do not activate without settlement. Prepare payment interaction for a command response only. Webhooks require payment details only for a billing decision or required diagnostic.

For immediate Change, do not infer payment from application when Stripe can apply an unpaid update, such as during resumption of a paused Subscription. Without sufficient payment evidence, leave the target unactivated.

Verify a reset against the observed source period. Retain a valid anchor from the selected pending update across restart. A null anchor or an older record supplies no anchor evidence. Require agreement with retained evidence on application. Clear it only when the obligation resolves.

For [[subscription#Scheduled activation]], an `active` Subscription with verified target application at the agreed boundary qualifies even with a draft Invoice. Do not retrieve or inspect the Invoice to decide activation. If `past_due` is observed before acceptance, retain the target without activating it.

Paid targets can have credits, discounts, or a different invoice total. Do not require catalog-total or collected-cash equality. Wrong ownership or target terms still refuse. Keep the [[stripe#Operation identity and correlation|references required for the operation]].

For a Customer without a cash balance, Stripe can mark a below-minimum invoice paid and carry the debt to the [invoice balance](https://docs.stripe.com/billing/customer/balance). A paid invoice does not prove cash collection.

| [Change](../domain/subscription.md#change-charging) | Stripe request                                                                                                                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Immediate upgrade                                   | Set `billing_cycle_anchor: { type: "now" }`, `proration_behavior=always_invoice` and `payment_behavior=pending_if_incomplete`. Verify the resulting anchor and target application. |
| Different cycle                                     | Use a Schedule. Set `billing_cycle_anchor=phase_start` and disable phase proration.                                                                                                |

### Invoice evidence

Use each [Invoice](https://docs.stripe.com/api/invoices/object?api-version=2026-11-18.endive) fact only for the decision it supports.

| Decision           | Evidence                                                                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Display            | Require evidence of finalization, such as `status_transitions.finalized_at`. Compare Event `created`, not Invoice `created`.                                                                         |
| Subscription work  | Check `parent.subscription_details.subscription` and known operation links. An omitted parent or missing link does not prove independence. Resolve missing facts only for applicable financial work. |
| Current failure    | Neither `attempted`, `attempt_count` nor `latest_charge` proves current failure. Verify the relevant payment state.                                                                                  |
| Collection blocked | Use `last_finalization_error` and applicable tax status to distinguish missing Customer information from provider failures.                                                                          |

Keep earlier `open`, `paid`, `void` and `uncollectible` summaries visible. If the event timestamp is unknown, the first accepted timestamped observation establishes ordering. Do not infer a timestamp from Invoice creation or receipt history.

### Purchase payments

Verify the intended Stripe Customer, captured currency and [[stripe#Operation identity and correlation|Purchase attribution]].

Keep an independently verified payment reference for continuation if a dependent read or interaction check fails. A malformed Intent link alone neither establishes nor invalidates Session ownership. Do not retain conflicting claims or treat a retained reference as settlement.

| Execution | Request                                                                        | Settlement evidence                                                                                                                                |
| --------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct    | Charge the commercial total in minor units.                                    | The bound PaymentIntent is `succeeded`. Both `amount` and `amount_received` equal the total.                                                       |
| Checkout  | Use the mapped Price and captured quantity. Do not enable adjustable quantity. | The payment-mode Session is `complete` with `payment_status: "paid"` or `no_payment_required` with `amount_total: 0`. Verify the exact item below. |

Require exactly one Checkout item with the mapped Price, currency and captured quantity. `has_more: true` already proves an extra item. Use Stripe's final total after discounts and adjustments, not catalog-total equality.

A complete [successful Intent snapshot](https://docs.stripe.com/payments/payment-intents/verifying-status) can establish Direct settlement. [Session payment status](https://docs.stripe.com/checkout/fulfillment) can establish Checkout settlement without a separate Intent check. Retrieve [missing line items](https://docs.stripe.com/expand#expansion-with-webhooks) when needed. Reject contradictory evidence. Verification does not require storing received amounts.

Apply known [charge limits](https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts) to the payment before collection, not to the published unit Price. For example, 100 units at $0.01 meet a $0.50 minimum. Stripe applies method, conversion and final amount restrictions.

Processing, required authentication, pending capture, failure, and cancellation do not authorize grants. Continue the same payment under [[purchase#Handle uncertain payment]]. [[purchase#Accept payment]] owns atomic purchase acceptance and grants.

### Lifecycle changes

Apply [[subscription#Renewal and payment failure]] to the current assignment, regardless of the event or Start route. Verify target activation separately under [[stripe#Verification by operation]].

| Verified status    | Synza policy                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`           | Eligible under the checks below. Outstanding Invoices alone do not block access.                                                              |
| `trialing`         | Require matching assigned terms. See [[subscription#Trial access]].                                                                           |
| `past_due`         | Preserve existing eligibility during Stripe recovery. Never activate or restore. Stripe settings can leave this status in place indefinitely. |
| `unpaid`, `paused` | Ineligible. Neither status ends the assignment.                                                                                               |
| `canceled`         | Verify termination. Core applies the [Free selection or default](../domain/subscription.md#cancel-and-move-to-free).                          |

Resolve the unique accepted owner through the scoped Subscription and Customer. Recheck the assignment and successor. Missing mutable metadata cannot suppress verified ineligibility, cutoff or termination. Never guess an owner or create a Customer.

| Change               | Required provider facts                                                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cancellation         | Use verified `cancel_at` when present. Otherwise, if `cancel_at_period_end` is true, use the bound item's verified period end. Refresh it after target application. Missing boundary evidence leaves the outcome unresolved; do not clear an accepted cutoff. |
| Cancellation removal | Confirm no `cancel_at` and no period-end cancellation from current scoped facts. A false `cancel_at_period_end` alone does not prove removal. Preserve later intent and successor checks.                                                                     |
| Loss of eligibility  | Current status suffices after ownership checks. Do not require unchanged terms or absence of pending updates.                                                                                                                                                 |
| Restoration          | Verify `active` or `trialing`, the local cutoff and the exact version mapping. Match the bound item, Price ID, quantity and currency across all item pages.                                                                                                   |

Restoration needs no renewal Invoice, event history, separate Price GET or publication check. Trial conversion activates no new target. Do not import external Plan or Schedule changes.

[[subscription#Cancel and move to Free]] defines cutoff and termination effects; [[subscription#Resume]] defines accounting preservation. [[webhookProcessing#Concurrency and ordering]] protects current intent and successors. [[webhook#Supported events]] and [[webhook#Failure results]] define event coverage and actionable failures.

## Subscription operations

Use [[stripe#Verification by operation]] for command responses, notifications and reconciliation. Sufficient authenticated evidence needs no additional event or retrieval.

For [[subscription#Change a Plan#Paid change admission]], require `active` for a new immediate replacement. Allow scheduling on `active` or `past_due`. For `trialing`, require a supported paid-term boundary to schedule. Reject other states for new Changes. Do not apply these gates to existing obligations or [[stripe#Verification by operation#Lifecycle changes|access decisions]].

| Request                                             | Stripe constraint                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paid Start                                          | Use [[stripe#Payment route selection]] for the owned Customer and selected Price.                                                                                                                                                                                                                                   |
| Immediate paid Change                               | [Pending updates](https://docs.stripe.com/billing/subscriptions/pending-updates) require automatic collection and a supported payment method. Require [[subscription#Change a Plan#Change charging]] and preserve the source if payment remains pending or fails. Expiry requires evidence for the original update. |
| Scheduled Change                                    | Verify Schedule ownership, current terms, future Price, cycle and agreed boundary. A confirmed phase does not prove activation.                                                                                                                                                                                     |
| Subscription-controlled End                         | Require explicit Resume before a paid Change. Never use Schedule attachment to clear cancellation. See [[subscription#Subscription command decisions]].                                                                                                                                                             |
| Replace scheduled target or Schedule-controlled End | Update the owned Schedule directly, preserving the current phase and required settings. No release or migration is needed. Verify the replacement and any cancellation clearance.                                                                                                                                   |
| Cancel or Resume                                    | Verify the effective cutoff or clearance, including any Schedule that controls it. Releasing a Schedule alone does not cancel the Subscription.                                                                                                                                                                     |
| Cancel during a pending update                      | For supported Subscription-controlled cancellation, send only `cancel_at_period_end=true`. Verify cancellation without voiding the upgrade Invoice and refresh the cutoff on application. Reject Cancel while the pending upgrade has an attached Schedule. Preserve the original payment.                          |

For [Schedule changes](https://docs.stripe.com/billing/subscriptions/subscription-schedules), Stripe requires all current and future phases and settings to preserve. Support only Synza-managed, single-item phases. Preserve current terms and metadata. Refuse unsupported discounts, taxes, custom phase or item settings, and custom invoice fields, descriptions or footers.

Creating a Schedule from a Subscription cannot include custom phases in that request. Attachment alone does not prove ownership. Do not adopt or modify external schedules or import external Price changes. These limits do not suppress verified access restrictions.

Stripe can attach a Schedule before Synza confirms ownership. If the creation response is lost despite SDK retries, neither another `subscribe` call nor a webhook can establish ownership from the attachment alone. Do not create a second Schedule. Follow [[stripe#Remote execution and local acceptance|operator investigation]].

Commands and deliveries can verify detachment from the current owned Subscription. Detachment does not prove withdrawal. For withdrawal verify the original source terms and removal of the future phase. After application verify End or clearance against the applied terms instead.

An owned final Schedule phase with `end_behavior=release` and no future commercial phase permits ordinary direct upgrade, continuation and verified expiry. Attachment alone requires neither Resume nor release. Verify the current phase against the applied item after an automatic split. The paid period can extend beyond release. Permit Schedule-controlled Cancel only when the verified phase ends at the paid item's period end.

Reconcile the original adjustment across detachment. Continue authentication only if the original obligation survives. Verify expiry independently of `expires_at` and source renewal.

Stripe [documents](https://docs.stripe.com/api/subscription_schedules/update) `billing_cycle_anchor=phase_start` as setting the anchor when the phase starts. Phase proration and update proration are separate controls. [Release](https://docs.stripe.com/api/subscription_schedules/release) stops future phases and leaves the Subscription in place.

**Sandbox evidence, not universal guarantees.** Host-supplied experiments used flexible billing, automatic collection and `2026-11-18.endive` requests. Retrieved events used `2026-08-26.dahlia`; pinned webhook rendering and delivery order remain unverified.

| Experiment | Observation and limit                                                                                                                                                                                                                                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A/B        | Reset-anchor charging and delayed authentication worked; payment preceded application. Cancellation preserved payment and followed the resulting period. Renewal expired one upgrade before its reported `expires_at`.                                                                                                                       |
| C          | One update replaced a target or Schedule-controlled End, preserving the current phase. Cycle changes billed a full target period; item identity changed and Invoice reason was `subscription_update`. Invalid-Price rejection preserved the Schedule. Lost responses and ordinary Subscription-controlled End replacement remain unverified. |
| D1         | A direct upgrade reset the anchor and split the Schedule. The full upgraded period survived automatic release without another Invoice.                                                                                                                                                                                                       |
| D3         | At coincident release and renewal, the pending upgrade expired before `expires_at`. Its attributed Invoice was void and its PaymentIntent canceled. The source renewed separately as `past_due`. This does not isolate the cause or prove authentication survives release.                                                                   |
| D4-A       | Stripe rejected even `end_behavior=cancel` alone while an update was pending. The Schedule, pending target, open adjustment and authentication remained unchanged. No cutoff was set. This did not test cancellation after application.                                                                                                      |

## Operation identity and correlation

Selection identity, provider resource identity, and event delivery identity serve different purposes.

A Stripe Subscription can span several assignments. Preserve attribution of earlier payments, pending work and confirmed future terms across replacement and termination. Metadata locates a selection; it does not prove ownership, payment or applied terms.

Use the verified Session mode to distinguish Checkout flows. For one-time payments, correlate by [[purchase#Buy a Plan|Purchase ID]], not by caller `requestId` or Stripe idempotency key.

| Operation                 | Stripe object                       | Correlation field                | Write boundary                                                                                                                                 |
| ------------------------- | ----------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct Start              | Subscription                        | `metadata.synza_subscription_id` | Selection at creation.                                                                                                                         |
| Checkout Start            | Session                             | `client_reference_id`            | Selection at Session creation.                                                                                                                 |
| Checkout Start            | Created Subscription                | `metadata.synza_subscription_id` | Same selection via `subscription_data.metadata`. Session metadata is not inherited.                                                            |
| Immediate paid Change     | Subscription                        | `metadata.synza_subscription_id` | Target in the [pending update](https://docs.stripe.com/billing/subscriptions/pending-updates) that changes the item.                           |
| Scheduled paid Change     | Target Schedule phase               | `metadata.synza_subscription_id` | Target in [phase metadata](https://docs.stripe.com/billing/subscriptions/subscription-schedules#use-phase-metadata), not on the current phase. |
| Purchase through Checkout | Session                             | `client_reference_id`            | Purchase ID at Session creation.                                                                                                               |
| Purchase through Checkout | Created PaymentIntent, when present | `metadata.synza_purchase_id`     | Same ID via `payment_intent_data.metadata` at Session creation.                                                                                |
| Direct Purchase           | PaymentIntent                       | `metadata.synza_purchase_id`     | Purchase ID at creation.                                                                                                                       |

Resolve local identity only for work that needs it. [[invoice#Synchronize invoice observations]] does not require selection attribution.

| Resource                  | Resolve through                            | Local identity evidence                                                                                                                       |
| ------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Subscription-mode Session | `subscription`, `invoice`                  | `client_reference_id` or a retained local Session link.                                                                                       |
| Subscription              | Accepted local Stripe Subscription mapping | Current assignment or pending target; `metadata.synza_subscription_id` locates a selection, not necessarily the initial or active assignment. |
| Invoice                   | `parent.subscription_details.subscription` | Retained invoice link or finalized `parent.subscription_details.metadata.synza_subscription_id`.                                              |
| Payment-mode Session      | `payment_intent`                           | `client_reference_id` or a retained local Session link.                                                                                       |
| PaymentIntent             | Session query by `payment_intent`          | `metadata.synza_purchase_id`, the linked Session reference, or a retained local payment link.                                                 |

Finalized invoice Subscription metadata is a historical snapshot. Draft metadata is not immutable. Subscription invoice-line metadata can reflect current Subscription metadata; do not use it as historical selection evidence.

Automatically split Schedule phases can retain predecessor metadata. Phase metadata alone does not identify the current commercial assignment.

Resolve retained bindings and verified event references before Stripe discovery. Discovery locates candidates. Reconciliation checks them against the original obligation. Neither a search result nor a missing ID authorizes dispatch.

| Available evidence | Recovery path | Limit |
| --- | --- | --- |
| Known resource ID | Retrieve the original resource if needed | Check conflicting links first. |
| Known related resource | Follow a verified relationship, such as Invoice to Subscription or Intent to Session | The relationship alone does not prove settlement. |
| Missing Start or Purchase link | Search the original Customer's relevant resources by selection or Purchase identity | A first match cannot establish uniqueness on incomplete results. |
| Renewal displaced the creation Invoice | Use the original link or locate the creation Invoice for the bound Subscription | Do not substitute a renewal Invoice. |

Automatic discovery can stop before exhausting history. If a decision requires a unique search result, verify the relevant scope or leave the decision unresolved. No match, competing matches and incomplete results do not prove nonexecution. See [[stripe#Remote execution and local acceptance]] for operator investigation.

Preserve original Start references across replacement. A creation Invoice can supply a missing Checkout link after activation. Verify the original selection, Customer and Subscription and exclude conflicting links. Do not replay Start or depend on display rows.

Keep additional financial references with the originating selection only when needed for payment continuation, attribution or reconciliation. Do not collect replacement Invoice links solely to complete payment history.

| Uncertain operation | Evidence for continuation                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------- |
| Change              | Read the bound Subscription and verify the selected terms.                                |
| Direct Start        | Match the original selection and Customer. Use the creation Invoice, never a renewal.     |
| Checkout            | Match the Session and local reference. Stripe has no direct `client_reference_id` filter. |

If using discovery, establish a unique match across relevant pages. If evidence is insufficient, return `OUTCOME_UNKNOWN`. Do not start another charge. See [[subscription#Pending payments and unknown outcomes]].

Missing, conflicting or ambiguous attribution blocks only decisions that require it. Never attribute an earlier payment to a successor from current pointers. Missing activation correlation must not suppress [[stripe#Verification by operation#Lifecycle changes|verified restrictions]] on an already-bound assignment.

For Purchases, use reliable references or documented relationships such as [Session lookup by PaymentIntent](https://docs.stripe.com/api/checkout/sessions/list). Do not require a Customer history scan. At acceptance, check that each payment reference belongs to the intended Purchase and cannot satisfy another. Without reliable evidence, follow [[purchase#Handle uncertain payment]].

Exclude verified Invoice-generated Intents from Purchase fulfillment. Conflicting Purchase references remain unresolved. Use [InvoicePayment lookup by Intent](https://docs.stripe.com/api/invoice-payment/list) only when origin remains unknown and affects the decision. Distinguish the Stripe-created default payment from an attached payment. Neither attachment nor missing Purchase metadata alone proves origin.

An event can prompt verification without identifying the payment for a Change. Verify [[stripe#Verification by operation|target activation]] from provider evidence, not the [[invoice#Synchronize invoice observations|local Invoice summary]].

| Observation                                                                                                            | Required outcome                                                                     |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A proration invoice is paid before the Change response arrives. The update is still pending.                           | Keep the source and its balances. Payment alone grants no target access.             |
| The target applies before the response arrives. A webhook accepts it. The Customer spends 10 of 100 units.             | The late response leaves 90 units. Record no second replacement activity.            |
| A delayed invoice names an earlier assignment. The same Stripe Subscription now has a successor and no pending Change. | Keep the original attribution. A valid display update does not change the successor. |
| Activation metadata is missing. The bound assignment is now verified as `unpaid`.                                      | Stop its eligibility. Do not infer termination or activate a replacement.            |

Do not assume a proration Invoice captured the pending target's metadata. If the snapshot identifies only the source, do not use it as proof of target payment. A later metadata update cannot repair the snapshot.

In sandbox checks the finalized adjustment Invoice identified the target even after expiry. The expiry event identified the Subscription, not the removed target. These observations do not guarantee metadata propagation. Retrieved events used `2026-08-26.dahlia`; pinned webhook rendering remains unverified.

Provider fields: [Session](https://docs.stripe.com/api/checkout/sessions/object?api-version=2026-11-18.endive), [Invoice](https://docs.stripe.com/api/invoices/object?api-version=2026-11-18.endive), and [metadata copying](https://docs.stripe.com/metadata#copy-metadata-to-another-object).

## Remote execution and local acceptance

Stripe work and Jazz acceptance are not one distributed transaction.

New catalog attempts follow [[stripe#Catalog publication#Interrupted push]]. Customer creation follows [[stripe#Customer synchronization]].

A lost response does not establish remote failure.

For API v1 Subscription or Purchase POST retries, reuse the original idempotency key and identical parameters. Keep that identity across calls or restarts if retrying. Stop unresolved retries within 24 hours of the original request. Stripe can return a cached `500` or treat a pruned key as new.

For persistent uncertainty, authorized operators can check the original purchase and Customer against Stripe resources, Dashboard request details and signed events. Reconcile through an authorized command or verified redelivery. Contact Stripe if evidence remains inconclusive. See [Stripe error handling](https://docs.stripe.com/error-low-level).

Subscription Start or a one-time purchase can stop before dispatch. A missing Stripe ID does not authorize another payment. See [[subscription#Pending payments and unknown outcomes]] and [[purchase#Handle uncertain payment]].

SDK POST retries keep the same key and parameters. GET and DELETE use no POST idempotency key.

Portal-session SDK retries also preserve the destination and original retry window. [[openCustomerPortal#Failures and retries]] owns uncertainty and another explicit Open.

Inspect current provider state before repeating uncertain payment work under [[subscription#Pending payments and unknown outcomes]] or [[purchase#Handle uncertain payment]].

After a known provider success and confirmed local conflict, reevaluate local acceptance without repeating the remote step. A local failure does not roll back Stripe. A delayed result must not overwrite a successor or repeat allowance effects.

Provider errors and interruption do not prove cancellation or rollback.

Current Stripe state can confirm End or Resume without another mutation only if [[subscription#Pending payments and unknown outcomes|unresolved work]] does not contradict the outcome.

[[webhook#Duplicates, ordering, and retries]] defines receipt redelivery.

## Manage saved cards

Reuse the accepted Customer association. Do not create a Stripe Customer or synchronize the profile. Keep remote requests outside Jazz transactions. Neither command writes display observations.

For [[customer#Prepare a payment method]], create a hosted [setup Session](https://docs.stripe.com/api/checkout/sessions/create?api-version=2026-11-18.endive) for that Customer. Limit eligible methods to cards. Pass both approved destinations unchanged. Stripe collects the card and handles confirmation and authentication. Return only usable navigation for the matching open setup Session. No financial obligation prevents another authorized attempt after a lost response.

For [[customer#Set the Customer default payment method]], verify the selected card's current identity and attachment with Stripe before updating `invoice_settings.default_payment_method`. Confirm the same Customer and selected method in the response. Report `OUTCOME_UNKNOWN` if the write might have applied without confirmation. Do not infer rejection from a lost response.

## Payment route selection

Apply [[subscription#New subscriptions]] and [[purchase#Payment interaction]]. Resolve the Stripe preference independently of [[customer#Observe saved payment methods|display observations]].

For a new payment that permits Direct execution, use the linked Customer's `invoice_settings.default_payment_method` if it is an eligible card. Do not infer a Customer default from attachment, Checkout or a Subscription preference.

| Provider evidence                         | Decision                                                                                      |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| Default absent or ineligible              | Do not charge it. Apply the operation's Checkout or `PAYMENT_REQUIRED` rule.                  |
| Preference lookup failed before dispatch  | Report the failure under [[billingApi#Shared errors]]. Do not infer absence or switch routes. |
| Payment execution or acceptance uncertain | Reconcile the original operation. Do not select another method.                               |

For a Direct Purchase, pass the selected method to the [PaymentIntent](https://docs.stripe.com/api/payment_intents/create). Confirm unattended payments with `off_session: true`. Leave purchase payment-method configuration, capture and discounts to Stripe.

For Subscription Start, `forceCheckout` defaults to `false`. Let Stripe attempt the current eligible default with `allow_incomplete`. A configured Customer `default_source` requires Checkout because Stripe can fall back to it. Merely attached legacy sources do not. Concurrent changes to legacy fallback configuration are unsupported. A [Subscription default](https://docs.stripe.com/payments/checkout/subscriptions/update-payment-details) overrides the Customer default for its invoices. Do not copy Customer preference changes to existing Subscriptions.

Preserve the selected method when authorization depends on it. Keep payment-specific evidence needed for authorization, attribution and [[stripe#Operation identity and correlation|continuation]]. Never silently substitute another method.

An off-session [SetupIntent](https://docs.stripe.com/payments/setup-intents), including Checkout setup mode, or `setup_future_usage: "off_session"` can prepare a card. Attachment alone does not prove preparation. Rely on [[purchase#Host responsibilities|host preparation]] and Stripe execution, not a readiness registry or per-charge preparation checks.

Require approved `successUrl` and `cancelUrl` before creating Checkout. Direct payment requires no Checkout destinations. Supplied destinations still follow [[billingApi#Return destinations]].

For incomplete Direct Start, continue the bound payment rather than switching to Checkout. Choose [creation behavior](https://docs.stripe.com/api/subscriptions/create) that attempts the authorized payment or complete any required confirmation. Do not wait for automatic progress when confirmation is required.

If the bound PaymentIntent requires SDK authentication and interaction is permitted, return `interaction_required` with the usable [[billingApi#Shared representations|action]]. Without a usable continuation, return `PAYMENT_REQUIRED`.

## Currency changes

[[subscription#Change currency]] uses ordinary End, then Start on the same Stripe Customer.

Stripe does not allow active subscriptions in different currencies on one Customer. Respect conflicts across Groups, add-ons and external subscriptions. Do not accept competing pending payments in different currencies for that Stripe Customer or create another Customer to bypass a conflict.

Optional setup-mode Checkout can save a suitable method before End. Setup neither creates the target subscription nor guarantees later payment or authentication success.

## Customer synchronization

Synchronization updates the recorded Stripe Customer; profile changes preserve its association. If no Stripe Customer ID is recorded, create one with the accepted profile, metadata, and native Customer correlation.

- Use bounded [[stripe#Remote execution and local acceptance|SDK retries]] within the call.
- If the SDK fails to create or update a Customer, report `OUTCOME_UNKNOWN` and retain the provider error. A failed retry does not rule out earlier success.
- A later call may attempt creation again when no association was saved. Interruption or concurrent calls can leave extra Stripe Customers.
- Apply [[customerLifecycle#Provider association]] at binding. Never use a competing, unaccepted result for payment.
- Explicit [[simulation|billing simulation]] supplies `test_clock` under [[stripe#Test clocks]].
- Report synchronization errors without rolling back the accepted local profile.

Reserve `synza_` metadata keys for internal correlation. Reject host collisions at the adapter boundary before provider mutation, without invalidating accepted provider-independent local Save.

Send metadata using Stripe's merge semantics. Supplied entries update remote keys; empty string values remove those keys. Omitted keys and an empty map remove nothing. Preserve unrelated remote metadata and internal references.

Local metadata replacement does not imply remote replacement.

Every explicit synchronization sends the accepted profile fields and metadata entries. No background refresh runs. Provider-limit errors remain visible; concurrent updates need not arrive in local acceptance order.

For [[customer#Observe saved payment methods]], use verified [[webhook#Supported events|snapshots]] without Stripe requests. Read `invoice_settings.default_payment_method` from the Customer. An explicit `null` reports clearance. Omission changes neither the preference nor its timestamp.

Compare [Event `created`](https://docs.stripe.com/api/events/object) independently for each instrument and the Customer preference. Ignore earlier timestamps. Accept ties in either order. Advance the timestamp even for unchanged values and explicit clearances. Detachment always wins.

## Customer deletion

Delete the recorded Stripe Customer through the configured client. Send no CREATE or profile UPDATE. [[customerLifecycle#Delete acceptance]] owns final local acceptance.

Confirm deletion of the recorded Stripe Customer. If DELETE fails, retrieve the same Customer. Report `OUTCOME_UNKNOWN` unless deletion or absence is verified. Deletion cancels active subscriptions.

The Stripe Customer must belong exclusively to its Synza billing owner. During cleanup, Synza sends no request to create, pay, or void an invoice or to issue a refund. [[customer#Delete a Customer]] owns other limits.

## Billing portal

The host owns portal configuration. Stripe applies its settings; Synza synchronizes supported billing changes.

Prefer hosted flows for [[purchase#Payment interaction|independent preparation]]. The [payment method update flow](https://docs.stripe.com/customer-management/portal-deep-links) sets the Customer default. Portal support for independent off-session preparation is unverified.

Use Stripe's default portal configuration. The host maintains compatible settings. Unsupported portal actions can change Stripe billing without updating Synza assignments; the host owns that configuration risk.

| Capability               | Supported scope                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invoices                 | Viewing and payment. Local display follows [[invoice#Synchronize invoice observations]].                                                                                                                          |
| Payment methods          | Management within existing supported flows; method updates alone prove no settlement.                                                                                                                             |
| Cancellation             | Period-end cancellation and supported cancellation removal under [[subscription#Cancel and move to Free]] and [[subscription#Resume]].                                                                            |
| Promotions and retention | Coupon-only discounts preserve Price, quantity, billing cycle, anchor and accepted future intent. A discount alone grants no access or allowances.                                                                |
| Billing details          | Stripe-side edits, including email and name. No reverse synchronization into Synza, host identity change, or authorization change. Later host-requested profile synchronization may overwrite overlapping fields. |

Plan, Price, quantity, pause, external future-Plan changes, billing-anchor reset, and immediate-cancellation financial treatment are outside the supported scope.

Use the active Customer's [[customerLifecycle#Provider association|accepted association]] without a profile UPDATE or fresh Customer retrieval solely for admission. Missing or uncertain creation follows [[stripe#Customer synchronization]].

Create the session for the associated Customer and approved return destination, then return the SDK's `session.url`. [[openCustomerPortal]] owns independent sessions and retries.

## Test clocks

[[simulation|Billing simulation]] owns the test workflow, accepted billing time, and continuation. This section defines Stripe-specific integration details.

Create a clock for the new test Customer and pass its ID as `test_clock`. SDK retries keep that clock. [[stripe#Customer synchronization]] governs creation retries and later calls.

Stripe advancement is asynchronous and forward-only, within provider step limits. `ready` confirms provider progression; `internal_failure` prevents further advancement. Clock polling needs no clock-specific webhook.

Disclose clock expiry and destructive deletion: deleting a clock deletes its associated test Customers and cancels their subscriptions. [[stripe#Provider references]] records provider constraints and evidence limits.

## Provider references

Reuse these sourced provider records before external research. They distinguish Stripe constraints, facts, and guidance from the linked Synza decisions.

[Invoice collection](https://docs.stripe.com/billing/invoices/subscription#collect-payment) prefers the Customer default payment method over the legacy Customer source when no higher preference applies. [Subscription payment types](https://docs.stripe.com/billing/subscriptions/payment-methods-setting) constrain generated invoices, not individual cards. These rules do not establish atomic selection across concurrent preference changes.

**Constraint** means a provider restriction. **Fact** describes provider behavior or field meaning. **Guidance** recommends integration behavior; it does not by itself select a Synza business policy.

[[stripe#Integration scope and API version]] specifies the API v1 request pin. The [lockfile](../../pnpm-lock.yaml) records Stripe SDK `23.4.0`. Neither determines the version of every source page.

All records are documentation evidence, not live-provider tests. Narrative guides are not version-pinned. API references can show a newer default version; check the request pin when field-level behavior matters. Todo owns implementation and verification results.

| Stripe statement                                                                                                                                                                                                     | Type             | Applicability                                                      | Authoritative source                                                                                                                                                                                            | Synza decision                                                                                       | Evidence limit                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API v1 idempotent retries must preserve parameters. A retained key replays the saved result, including a `500` response after execution begins.                                                                      | Constraint; fact | API v1 mutations using idempotency keys                            | [Idempotent requests](https://docs.stripe.com/api/idempotent_requests)                                                                                                                                          | [[stripe#Remote execution and local acceptance]]                                                     | Not API v2 semantics. Validation or concurrent-execution rejection can occur before a result is saved.                                                                                                    |
| Check Checkout payment status before fulfillment, and fulfill once even under concurrent calls. Completion alone is not universal payment proof.                                                                     | Guidance         | Checkout fulfillment, including delayed payment methods            | [Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment?ui=full-page)                                                                                                                               | [[subscription#New subscriptions#Activation]]                                                        | This does not approve additional payment methods or prescribe Synza's local transaction/schema design.                                                                                                    |
| Pending updates support `metadata`. They normally apply only on successful payment. A populated `pending_update` means the change has not applied.                                                                   | Fact             | Update Subscription, not Update Subscription Item                  | [Pending updates](https://docs.stripe.com/billing/subscriptions/pending-updates)                                                                                                                                | [[stripe#Verification by operation]]                                                                 | Sandbox evidence under [[stripe#Subscription operations]] does not cover unpaid application during paused resumption.                                                                                     |
| A Price's base currency, amount, and recurring terms cannot change through the API.                                                                                                                                  | Fact             | Fixed recurring Prices                                             | [Manage prices](https://docs.stripe.com/products-prices/manage-prices)                                                                                                                                          | [[stripe#Verification by operation]]                                                                 | A Price ID does not identify a local Plan version or prove the actual Subscription currency.                                                                                                              |
| Proration can credit unused service. Stripe's calculation assumes previous invoices will be paid and can therefore credit unpaid time.                                                                               | Fact             | Subscription changes using prorations                              | [Prorations](https://docs.stripe.com/billing/subscriptions/prorations)                                                                                                                                          | [[subscription#Change a Plan#Change charging]], [[stripe#Verification by operation]]                 | A credit is not an automatic cash refund. Provider calculation does not select Synza's Change timing or unpaid-source policy.                                                                             |
| A Price's billing period combines `interval` and `interval_count`. When the recurring interval changes, classic billing resets the anchor by default. Flexible billing preserves it by default.                      | Fact             | Subscription updates                                               | [Change prices](https://docs.stripe.com/billing/subscriptions/change-price#billing-periods), [Billing modes](https://docs.stripe.com/billing/subscriptions/billing-mode/compare#reset-the-billing-cycle-anchor) | [[subscription#Change a Plan#Change charging]], [[stripe#Verification by operation]]                 | Guide evidence only. Test the request parameters locally and the resulting anchor in Stripe integration tests under the pinned API version.                                                               |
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
