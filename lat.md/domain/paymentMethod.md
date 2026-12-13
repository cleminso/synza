# Payment methods

How does Synza synchronize saved payment methods and list their local summaries?

## Contents

Use these tasks for saved-method observations, not default selection or settlement.

- [Synchronize saved payment methods](#synchronize-saved-payment-methods)
- [List payment methods](#list-payment-methods)
- [Payment method summaries](#payment-method-summaries)
- [Acceptance scenarios](#acceptance-scenarios)
- [Scope limits](#scope-limits)

## Synchronize saved payment methods

Synchronize reusable instrument summaries only after verifying scoped identity and Customer ownership.

[[webhook#Supported events]] owns event routing. Checkout can refresh an instrument only after verifying its saved association. [[stripe#Verification by operation]] owns provider verification.

Summaries show the last accepted observations. They do not establish current Stripe state or prove that a payment method is a usable default. [[stripe#Payment route selection]] verifies the billing default independently of the display flag.

Refresh default flags from existing verified Customer-default observations, not attachment or a Subscription-specific default. Apply the observed default consistently across the Customer's known methods. This adds no provider read or refresh-event requirement.

At acceptance, recheck native Customer identity, ownership, and terminal detachment. Concurrent display-only updates can overwrite earlier values while preserving coherent card fields. They require no display revision check or provider refetch solely because another display update accepted.

Detachment remains terminal even before attachment or without the former Customer in the payload. Delayed observations cannot restore it. Create no Customer or association merely to record detachment. [[webhookProcessing#Retention and removal]] owns retained terminal protections.

## List payment methods

`billing.listPaymentMethods({ customerId, limit, offset })` returns a page of accepted local saved-payment-method summaries on the server.

`customerId` is required and scopes every lookup. Require an existing Customer; a missing Customer fails rather than returning an empty page or creating one. Do not run Customer setup or call Stripe.

Apply [[billingApi#Financial query pagination]]. Order by `paymentMethodId` ascending. Exclude verified detached associations.

## Payment method summaries

Return public instrument observations, not raw provider records, internal revisions, or Customer row references.

| Public fields                                           | Meaning                                                             |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| `paymentMethodId`                                       | External payment-method identifier.                                 |
| `type`                                                  | Observed instrument type.                                           |
| `isDefault`                                             | Boolean indicating the last observed Customer default, for display. |
| `cardBrand`, `cardLast4`, `cardExpMonth`, `cardExpYear` | Nullable card details, present together or null together.           |

Keep card fields coherent; do not combine details from different observations. The displayed default may be stale. Summaries do not identify a payment's method and prove neither settlement nor access.

[[billingApi#Shared representations]] defines server types and host JSON encoding.

## Acceptance scenarios

These cases protect terminal detachment, ownership, coherent observations, and provider-independent reads.

| Scenario                                                                                                           | Required observation                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Detachment arrives before attachment, or a prepared attachment accepts later                                       | Preserve terminal detachment; create no replacement association.                                                                          |
| Another display-only method observation accepts during acquisition                                                 | Permit the prepared display update without requiring display ordering; preserve coherent card fields, ownership, and terminal detachment. |
| Method ownership or native Customer identity changes during acquisition                                            | Reject prepared acceptance; do not attribute another Customer's instrument or bind it to a replacement Customer.                          |
| An authorized method read for an existing Customer runs on an available Synza instance while Stripe is unavailable | Return the accepted local page with unchanged pagination and locally accepted detached associations excluded. Make no Stripe request.     |

## Scope limits

Saved-method synchronization adds no payment-method setup, set-default, or detach methods.

Use the [[stripe#Billing portal|provider portal]] and hosted payment pages for supported interactions. A method update alone proves no settlement; [[invoice#Payment attention]] owns payment continuation.
