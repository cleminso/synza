# One-time purchases

A Purchase acquires a declared one-time Plan. It can grant lifetime access, prepaid units or a license fulfilled by the host. It does not settle an invoice or collect a debt for past usage.

Standalone charges for arbitrary amounts without a Plan are outside Synza's current scope.

## Contents

Use `purchase` to buy or continue. Use server reads to inspect local acquisitions.

- [Buy a Plan](#buy-a-plan)
- [Payment interaction](#payment-interaction)
- [Accept payment](#accept-payment)
- [Grant access or units](#grant-access-or-units)
- [Purchase results](#purchase-results)
- [Handle uncertain payment](#handle-uncertain-payment)
- [Read purchases](#read-purchases)
- [Purchase scenarios](#purchase-scenarios)
- [Host responsibilities](#host-responsibilities)

## Buy a Plan

Authorize each call under [[authorization#Host boundary]]. Only a new HTTP Purchase can [[customer#Identify HTTP requests|initialize a Customer]].

| Concept | Question | Owner |
| --- | --- | --- |
| Intent | Is this a new acquisition or the same Purchase? | The input rules below identify the work. |
| Payment | Does verified settlement belong to this Customer and these captured terms? | [[purchase#Accept payment]] |
| Fulfillment | What does acceptance grant, and what remains for the host? | [[purchase#Grant access or units]], [[purchase#Host responsibilities]] |

| `purchase` input | Meaning |
| --- | --- |
| `planId` | Start an independent Purchase, even for the same Plan. |
| `planId` and `requestId` | Find the Purchase for this intent or start one if none exists. Concurrent submissions identify one Purchase. |
| `purchaseId` | Continue only that Customer's Purchase. Return `NOT_FOUND` if absent. Do not supply `planId`, `requestId` or `quantity`. |

Reject other identity combinations with `INVALID_INPUT`. All three forms use the same payment and acceptance rules.

`requestId` is optional. To identify a Purchase after a lost response, save `requestId` with the Customer ID and intended terms before the first `purchase` call. Reuse it for [[purchase#Handle uncertain payment|the same intent]]. Use a new ID for a new intent.

Synza binds `requestId` to the internal Customer and Purchase for the Purchase lifetime, even after definitive failure. No binding transfers to a replacement Customer.

For an existing intent, return `CONFLICT` if the Plan ID, normalized quantity or an explicit payment requirement conflicts. Use captured terms before considering new admission. A changed declaration or omitted Plan does not invalidate a continuation.

For a new Purchase, select a [[catalog#Publish and update Plans#Purchase selection|ready one-time offer]]. Before requesting payment, establish the Purchase identity, original Customer, exact Plan version, quantity and [[purchase#Payment interaction|payment requirements]]. Apply [[purchase#Grant access or units]].

Return `NOT_FOUND` for an unavailable offer. Return `INVALID_INPUT` for a published Free or recurring Plan, regardless of its billing cycles.

Purchases occupy no subscription slot. Separate Purchases and Subscriptions can coexist in the same Group.

## Payment interaction

The host authorizes the interaction under [[authorization#Host boundary]]. The provider selects a compatible payment under [[stripe#Payment route selection]].

| Requirement | Permitted execution |
| --- | --- |
| Interactive payment permitted (default for new Purchases) | Use Checkout if requested or required for disclosure. Otherwise use the eligible, authorized Customer default, or Checkout if none qualifies. |
| Hosted payment required | Require a hosted payment experience. Do not charge a saved method directly. |
| Unattended payment required | Require explicit trusted server authorization and an eligible current Customer default. Never start Checkout or return a challenge. |

Customers can [[customer#Prepare a payment method]] for unattended use without a Subscription or prior Purchase. [[purchase#Host responsibilities]] governs enrollment. A browser request cannot initiate an unattended charge, even on continuation.

Preserve the original requirements on continuation, including when the caller omits them. A new default method or return destination does not redirect an existing payment. Apply [[billingApi#Return destinations]] to navigation.

Resolve eligibility before reservation. A failed preference lookup is not a refusal. Reserve the selected route with the Purchase. Only the caller that receives confirmation of a new reservation can initiate collection. Other callers inspect the original payment.

If unattended payment is unavailable, retain the refusal for a named intent only. A later method change or provider notification cannot turn that refusal into a payment or a grant.

## Accept payment

Verify that payment satisfies the original Customer's Purchase and captured commercial terms. A redirect, event name or metadata alone does not prove settlement. [[stripe#Verification by operation#Purchase payments]] owns Stripe evidence.

One payment can fulfill at most one Purchase. Do not grant on ambiguous or conflicting attribution. Accept payment attribution, Purchase acceptance, configured grants and [[activity#Activity kinds|purchase activity]] together under [[storage#Acceptance composition]].

Commands and verified deliveries can establish the first payment references. Check exclusive ownership of the Purchase and each payment reference in the acceptance transaction. Never clear or replace a retained reference. After acceptance, only compatible settlement evidence can add a missing reference.

Accept once, including when commands and verified notifications compete. Preserve the original Customer identity. Late work cannot recreate a deleted Customer, affect a replacement or restore consumed units.

## Grant access or units

Use the captured Plan version and quantity for [[entitlement#Grant allocations]]. Access starts at Purchase acceptance, inclusive. The commercial total is the normalized unit price times quantity, not a record of cash received.

| Inclusion | Effect of one accepted Purchase |
| --- | --- |
| Boolean | Grant access once per Feature, regardless of quantity. Separate Purchases retain separate sources. |
| Metered | Grant the declared limit times quantity in one allocation per Feature. Each effective limit must be a positive safe integer. |
| `includes: []` | Record the acquisition without Entitlements. The host can fulfill the purchased quantity. |

Use exact arithmetic. Reject invalid or unrepresentable totals and grants before payment. [[catalog#Set prices and billing cycles]] owns unit pricing and quantity eligibility.

Purchased units add up, never reset and do not expire. Subscription changes do not replenish or remove them. [[entitlement#Combine subscription and purchased units]] owns spending order.

## Purchase results

Successful commands return `purchaseId`, `status`, nullable `paymentUrl` and any applicable `requiredAction` under [[billingApi#Shared representations]]. Classify outcomes by evidence, not the failed execution step.

| Evidence | Command outcome |
| --- | --- |
| Local acceptance confirmed | `accepted`, including replay |
| Usable, permitted interaction on the original payment | `interaction_required` with a URL or action |
| Known unfinished payment work without immediate Customer action | `pending` |
| Payment needs intervention without a permitted continuation, including expiry, cancellation or unavailable unattended payment | `PAYMENT_REQUIRED` |
| Execution or acceptance cannot be established | `OUTCOME_UNKNOWN` |

Use [[billingApi#Shared errors]] for other failures. An error need not include `purchaseId`. A failed attempt does not by itself prove that another obligation is safe.

## Handle uncertain payment

Prevent duplicate financial obligations, not repeated attempts. Identifying the Purchase permits continuation. It does not guarantee [[stripe#Operation identity and correlation|discovery]] of the payment or prove settlement.

| Situation | Required outcome |
| --- | --- |
| Lost response with `requestId` | Repeat the same intent. If already bound, reconcile that Purchase. |
| Lost response with only `purchaseId` | Continue by Purchase ID. |
| Lost response without either ID | Do not retry by Plan. An authorized operator must identify the original work. Accepted history cannot exclude an unfinished payment. |
| Original payment known | Continue it when possible. Retain reliable references needed for continuation and attribution with the accepted outcome. |
| Dispatch or local acceptance uncertain | Reconcile reliable evidence. Repeat payment work only if it cannot create another obligation. Missing references and elapsed time alone are insufficient. |
| Definitive failure | Preserve the original binding. Do not turn a retry into a new Purchase. |

No automatic recovery is guaranteed. An interruption can lose an observed reference. Persistent uncertainty can require manual investigation under [[stripe#Remote execution and local acceptance]]. [[billingApi#Client commands]] governs browser retries.

## Read purchases

Authorized Promise and Effect reads require an existing Customer. Read local state only. Do not contact the provider, return payment actions, reconcile payment or grant benefits. Use `purchase` for continuation.

| Server read | Result |
| --- | --- |
| `getPurchase({ customerId, purchaseId })` | Matching Purchase or `null`. A null `acceptedAt` means only that local acceptance is absent. |
| `listPurchases({ customerId, limit?, offset? })` | Accepted acquisitions only, including those without Features. Order by `acceptedAt` descending, then `purchaseId` descending. Apply [[billingApi#Financial query pagination]]. |

Return Purchase ID, caller `requestId` when supplied, Plan ID and version, quantity, unit price, currency, commercial total, configured benefits for the purchased quantity and acceptance time. Keep provider records private.

History describes acquisitions, not remaining balances or payment attempts. See [[customer#Customer summaries]] and [[customer#Delete a Customer]]. No browser read method or HTTP read endpoint is added.

## Purchase scenarios

Apply the same settlement and fulfillment criteria to every payment source.

| Situation | Outcome |
| --- | --- |
| Two workers submit the same Plan and quantity with the same `requestId` for one Customer | One Purchase and at most one obligation. Neither worker can assume that a missing payment ID permits another charge. |
| A pack costs $10 and grants 1,000 credits. Quantity is three. | Commercial total $30. Grant 3,000 credits once. |
| The host disables quantity and changes the price | Continue the original three packs on their original terms. Reject a new three-pack request. |
| Retry the same intent with quantity two | `CONFLICT`. Do not amend the Purchase. |
| Unattended payment has no eligible default, needs authentication or is declined | `PAYMENT_REQUIRED`. Do not switch to hosted payment. |
| Provider confirms settlement before local acceptance | Lookup shows no acceptance. A command or verified notification can complete fulfillment. |
| Confirmation repeats after 30 of 1,000 credits were spent | Keep 970 credits and one acceptance activity. |

## Host responsibilities

The host owns licensing, payment consent and refund policy.

- Deduplicate license fulfillment by accepted `purchaseId`. Issue the purchased quantity. The host owns activation, device limits, update rights and release eligibility. Optional [[webhook#Handler delivery|handlers]] do not guarantee fulfillment.
- Ensure off-session preparation. Enrollment must explicitly cover the current Customer default, including eligible replacements, the trigger or frequency and the amount calculation. Do not charge a replacement outside that consent.
- Decide refund policy. Provider refunds, disputes and revocation do not automatically change Synza grants.
