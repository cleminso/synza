# Open the customer portal

An authorized Caller opens Stripe self-service for a resolved Customer. Success returns a navigation URL, not confirmation of a billing change.

## Contents

Follow session access separately from confirmed billing effects.

- [Open a session](#open-a-session)
- [Safety guarantees](#safety-guarantees)
- [Failures and retries](#failures-and-retries)
- [Apply portal changes](#apply-portal-changes)
- [Acceptance scenarios](#acceptance-scenarios)

## Open a session

The Caller receives a URL and chooses when to navigate.

```ts
const { url } = await billing.customerPortal({ customerId, returnUrl });
```

`customerPortal` returns `{ url }` through the HTTP, Promise, and Effect surfaces. Trusted server calls require an existing Customer and an explicit authorized `customerId`. Browser input omits `customerId` under [[billingApi#Customer resolution]].

Use the supplied `returnUrl` or the host-configured default. Validate the effective destination before Customer writes, including a default or override, under [[billingApi#Return destinations]]. Checkout destinations and browser-origin controls remain separate.

1. Resolve the Customer. For HTTP, apply [[customer#Identify HTTP requests|first-use or profile refresh rules]].
2. Ensure the Customer's Stripe association under [[stripe#Billing portal]].
3. Create an independent portal session and return `{ url }`.

Synza does not revoke issued URLs.

## Safety guarantees

Authorize billing management and validate the effective return destination before Customer writes or provider effects.

The host authenticates the Caller and authorizes the enabled portal capabilities under [[authorization#Host boundary]]. Destination approval follows [[billingApi#Return destinations]]. [[stripe#Billing portal]] owns exclusive association checks.

Portal navigation proves no payment or activation and grants no access or allowances. HTTP Customer initialization can still assign eligible Free defaults under Customer rules.

## Failures and retries

Session failure does not roll back accepted local Customer setup.

Distinguish invalid input, denied access, unavailable service, and uncertain provider completion. SDK retry rules belong to [[stripe#Remote execution and local acceptance]].

After an unconfirmed session result, return `OUTCOME_UNKNOWN`. The Caller may explicitly Open again for another independent session. Retain no portal session for cross-call recovery.

If no Customer association was saved, a new Open may attempt Customer creation under [[stripe#Customer synchronization]].

## Apply portal changes

Synza cannot enforce per-action permissions inside the portal. Apply verified changes under the following contracts.

- The provider manages payment methods. A portal return neither confirms [[stripe#Billing portal|preparation]] nor refreshes [[customer#List payment methods|local observations]].
- Invoices and payment continuation follow [[webhook]].
- Cancellation and removal follow [[subscription#Cancel and move to Free]] and [[subscription#Resume]], using [[stripe#Verification by operation#Lifecycle changes]].
- Coupon-only promotions and billing-profile edits follow [[stripe#Billing portal]].

## Acceptance scenarios

These scenarios specify results and forbidden effects, not runtime verification.

| Scenario                                                                         | Required result                                                                                                                                                         |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An unauthorized Caller or invalid return destination requests Open               | Create no session or Customer changes.                                                                                                                                  |
| An authorized HTTP Caller has no local Customer                                  | Initialize under Customer rules, then Open without a separate setup call. A trusted server call instead returns not found.                                              |
| Exclusive association ownership cannot be verified                               | Issue no session for that association.                                                                                                                                  |
| Session response is lost after local setup                                       | Preserve accepted local setup and report uncertainty. Another explicit Open may request an independent session.                                                         |
| Portal navigation or a method update occurs without verified required settlement | Grant no target access or allowances; continue the affected original operation.                                                                                         |
| A coupon-only promotion or retention offer is accepted | Apply the coupon rules in [[stripe#Billing portal]]. Preserve assignment, consumption and allowance clocks. |
| Billing email or name is edited in Stripe                                        | Change no Synza profile, host identity, or authorization. Later host synchronization may overwrite the Stripe edit.                                                     |

[[webhook#Acceptance scenarios]] covers delayed, duplicate, and reordered notifications.
