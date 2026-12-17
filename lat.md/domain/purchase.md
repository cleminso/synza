# One-time purchases

A purchase pays for a declared Plan without creating a Subscription. It can grant Boolean access, metered units, or no Features.

## Contents

Use `billing.purchase` to buy a Plan; the host manages licensing and recharge policy.

- [Buy a Plan](#buy-a-plan)
- [Accept payment](#accept-payment)
- [Grant access or units](#grant-access-or-units)
- [Purchase results](#purchase-results)
- [Handle uncertain payment](#handle-uncertain-payment)
- [Read purchases](#read-purchases)
- [Purchase scenarios](#purchase-scenarios)
- [Host responsibilities](#host-responsibilities)

## Buy a Plan

Call `billing.purchase` with `planId` to start a purchase, or with `purchaseId` to continue it. Plan pricing follows [[catalog#Set prices and billing cycles]].

```ts
await billing.purchase({
  customerId: "org_123",
  planId: "credit_pack",
  successUrl,
  cancelUrl,
});
```

The Promise, Effect, and browser surfaces share this command. Trusted server calls require an existing Customer and an explicit authorized `customerId`. Browser input omits `customerId`. [[billingApi#Customer resolution]], [[billingApi#Return destinations]], and [[billingApi#Shared errors]] apply.

Capture the internal purchase identity, exact Plan version, price, currency, and inclusion terms before payment work. Retain known provider links.

Only the command that confirms preparation may create the Direct payment or Checkout Session. Continuation, reads and webhooks use the original route. They never dispatch another payment.

[[stripe#Operation identity and correlation]] owns provider purchase references.

Purchases occupy no subscription slot and replace nothing. Separate purchases and subscriptions can coexist, including in the same Group. A purchase is not a subscription, renewal, or same-Plan subscription no-op.

The [[catalog#Set prices and billing cycles|credit pack]] adds 1,000 credits without changing the workspace's Plan. It does not grant `premium_models`.

[[stripe#Payment route selection]] owns direct-payment and Checkout selection. Host authorization applies to either route.

## Accept payment

Verify the intended Customer, purchase, selected price, currency, and required payment before granting.

Confirm local preparation before dispatching payment work. Accept the verified payment, configured grants, provider attribution, and required [[activity#Activity kinds|purchase activity]] together, once per purchase. [[storage#Acceptance composition]] owns local acceptance.

One Stripe payment can fulfill at most one purchase. Leave [[stripe#Operation identity and correlation|conflicting attribution]] unresolved. Duplicate notifications must not repeat fulfillment.

A Checkout return, metadata alone, or an event name does not prove payment.

Keep captured price and received payment separate. Neither amount defines net payout or a refund-adjusted balance.

The received amount is an optional provider observation, including zero. [[stripe#Verification by operation#Purchase payments]] owns payment evidence.

## Grant access or units

The Plan's inclusions define its grants.

- Boolean Feature inclusions grant access without a metered balance.
- Metered inclusions grant their declared units.
- `includes: []` is valid when the host needs no Synza Feature checks.

Purchased units do not reset or expire. Separate settled purchases add their configured units. Subscription changes and resets do not replenish or remove them.

Repeated Boolean purchases retain separate sources. Effective access remains Boolean.

Keep each Entitlement's source and Feature identity under [[entitlement#Check Feature access]]. Purchased metered allocations omit the reset marker. [[entitlement#Combine subscription and purchased units]] owns combined balances and spending order.

## Purchase results

Results describe local acceptance or continuation of the same purchase, not a raw provider response.

Return `purchaseId`, `status`, nullable `paymentUrl`, and any applicable `requiredAction` under [[billingApi#Shared representations]].

| Status                 | Meaning                                                                    |
| ---------------------- | -------------------------------------------------------------------------- |
| `accepted`             | Required payment verification and local purchase acceptance are complete.  |
| `interaction_required` | A usable payment URL or authentication action continues the same purchase. |
| `pending`              | Known unfinished work has no immediate Customer interaction.               |

There is no `scheduled` result. Both `purchase` and `getPurchase` return `pending` while payment is known to be processing without required Customer action.

If the Customer must act but no usable continuation remains, fail with [[billingApi#Shared errors|PAYMENT_REQUIRED]]. Examples include confirmed payment cancellation and Checkout expiry. Null navigation or action fields prove no acceptance.

## Handle uncertain payment

A lost response proves neither success nor rollback.

Without `purchaseId`, each call starts a separate purchase. With `purchaseId`, authorize the same Customer and continue only that purchase. Preserve its captured terms and known payment route. Reject conflicting selection input. Do not infer continuation from Plan or Group.

Continue authentication on the same payment. Do not create another charge or replacement Checkout to recover an uncertain result. An accepted purchase returns its accepted result without repeating grants.

Independent new-purchase calls can create duplicate payments; manual correction can be needed. There is no caller `requestId` requirement or replay guarantee for calls without `purchaseId`. [[billingApi#Client commands]] forbids automatic browser retries.

If the first response is lost before the caller receives `purchaseId`, do not retry by Plan. An authorized operator must inspect the Customer's [[authorization#Native data access|stored purchases]] and verify [[stripe#Operation identity and correlation|Stripe references]]. Continue only an identified purchase. An empty accepted list does not rule out pending payment.

## Read purchases

Server reads expose purchase state and accepted purchases, including purchases with no Features.

- `getPurchase({ customerId, purchaseId })` returns the Customer's purchase state and known continuation, or `null` when no matching purchase exists.
- `listPurchases({ customerId, limit?, offset? })` returns only accepted purchases. Order by `acceptedAt` descending, then `purchaseId` descending.

Both reads require an existing Customer and host authorization. Promise and Effect surfaces share these reads. Return the purchase identity, selected Plan and captured terms, status, and acceptance time when accepted. Keep provider records private.

`getPurchase` uses [[purchase#Purchase results]] for continuation. Reauthorize navigation under [[billingApi#Return destinations]]. Reads create no payment or grants.

If Stripe confirms settlement before local acceptance, `getPurchase` returns `pending`. Only `purchase` or webhook processing can complete fulfillment.

Listing uses [[billingApi#Financial query pagination]]. These are purchase reads, not general payment history. They add no browser read method or HTTP read endpoint.

The host reads accepted purchases for licensing and deduplicates its work by `purchaseId`. Optional [[webhook#Handler delivery|host handlers]] do not guarantee fulfillment. [[customer#Customer summaries]] owns purchased Entitlement summaries.

## Purchase scenarios

Use [[stripe#Verification by operation#Purchase payments]] for both commands and [[webhook#Supported events|Stripe events]]. Record [[activity#Activity kinds|purchase activity]] only on first acceptance.

| Initial state                         | Command or example event                     | Verified outcome and billing change                                                                            | Purchase activity     |
| ------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------- |
| No Stripe resource ID is known | Two backends continue the same `purchaseId` | Keep the original route. Neither caller may initiate a second independent payment. | None while unresolved |
| Two purchases reference the same PaymentIntent | Both attempt acceptance concurrently | Accept only the uniquely verified purchase. If attribution is ambiguous, grant neither. | At most one `purchase.accepted` |
| Direct payment needs authentication   | `purchase` with `purchaseId`                 | Return the existing action. Do not create a second payment or grant units.                                     | None                  |
| Direct payment response lost; default card removed | Continue the same `purchaseId` | Keep the direct route. Do not switch to Checkout or repeat an uncertain charge. | None while unresolved |
| Checkout response lost; default card added | Continue the same `purchaseId` | Keep the Checkout route. Do not charge the card or create another Session while the outcome is unknown. | None while unresolved |
| Direct payment pending                | `payment_intent.succeeded`                   | Verify the bound payment and received amount. Accept the purchase and grant once.                              | `purchase.accepted`   |
| Checkout complete, payment processing | `checkout.session.completed`                 | Payment is not yet verified. Keep the purchase pending.                                                        | None                  |
| Same Checkout settles                 | `checkout.session.async_payment_succeeded`   | Verify payment and an exact item match. Accept the purchase and grant once.                                    | `purchase.accepted`   |
| Checkout total is zero                | `checkout.session.completed`                 | Verify `no_payment_required`, zero total and matching items. Accept even with no Features.                     | `purchase.accepted`   |
| Payment canceled                      | `payment_intent.canceled`                    | Confirm cancellation. Grant nothing. With no usable continuation, `getPurchase` fails with `PAYMENT_REQUIRED`. | None                  |
| Accepted purchase                     | Repeat `purchase` with the same `purchaseId` | Return the accepted result. Do not repeat payment or grants.                                                   | No duplicate activity |
| 30 of 1,000 purchased credits consumed | A second event confirms the same payment | Keep 970 credits. Do not recreate the grant. | No duplicate activity |
| Checkout has an extra item on the second page | `checkout.session.completed` | The items do not match the purchase. Grant nothing even if Stripe reports payment. | None |

## Host responsibilities

The host owns software licensing and recharge policy.

- Software activation, device limits, license keys, update rights, and release eligibility stay with the host.
- The host decides refund policy. Stripe executes refunds. Synza owns its purchase grants.
- Refunds, disputes, and revocation do not automatically change Synza grants.
- The host owns recharge preferences, authorization, threshold evaluation, and purchase invocation. Thresholds are not billing intervals or shared Plan terms.
- A saved payment method alone does not establish consent. Unattended purchases need an authorized payment route; Checkout navigation alone is insufficient.
