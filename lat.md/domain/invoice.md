# Invoices

How does Synza synchronize invoice observations, list local summaries, and expose payment attention?

## Contents

Use these tasks for invoice observations and reads, not payment or access decisions.

- [Synchronize invoice observations](#synchronize-invoice-observations)
- [List invoices](#list-invoices)
- [Invoice summaries](#invoice-summaries)
- [Payment attention](#payment-attention)
- [Acceptance scenarios](#acceptance-scenarios)
- [Scope limits](#scope-limits)

## Synchronize invoice observations

Stripe issues invoices and collects payment. Synza keeps best-effort local invoice summaries for known Customers. Summaries are not a financial ledger, payment proof, or an access decision.

Record valid basic observations without requiring subscription attribution or settlement. [[webhook#Supported events]] owns event routing. [[stripe#Verification by operation]] owns provider verification.

Keep one accepted local summary per external invoice in the configured Stripe scope.

Keep display conversion separate from payment verification. Optional display failure must not block required business acceptance. Business acceptance can complete with missing or stale display; report skipped conversion, not a confirmed refresh.

Display is best effort. Promise no durable or eventual refresh, complete history, or guaranteed-current view.

Invoice webhooks refresh summaries. Direct Start commands verify payment and return any required interaction without writing a display summary.

At acceptance, recheck native Customer identity, ownership, destination, safe numeric/date representation, and terminal draft deletion. Accept one coherent snapshot. The last accepted coherent snapshot wins, including concurrent display-only updates. Acceptance of another display-only update does not, by itself, require a display revision check or provider refetch.

Preserve draft deletion even when it is the first observation and no invoice row exists. Delayed observations must not restore or create the deleted summary. [[webhookProcessing#Retention and removal]] owns retained deletion evidence.

An update invoice without applicable Change intent has observation work only. Change requires verified target application, not proof of one exact invoice or original request execution.

## List invoices

`billing.listInvoices({ customerId, limit, offset })` returns a page of accepted local invoice summaries on the server.

`customerId` is required and scopes every lookup. Require an existing Customer; a missing Customer fails rather than returning an empty page or creating one. Do not run Customer setup or call Stripe.

Apply [[billingApi#Financial query pagination]]. Order by `createdAt` descending, then `invoiceId` ascending. Exclude verified deleted drafts without discarding needed deletion evidence.

## Invoice summaries

Return basic public observations, not raw provider records, internal revisions, Customer row references, or payment allocations.

| Public fields                               | Meaning                                                         |
| ------------------------------------------- | --------------------------------------------------------------- |
| `invoiceId`                                 | External invoice identifier.                                    |
| `number`, `description`, `hostedUrl`        | Nullable printed invoice label, description, and hosted URL.    |
| `createdAt`, `periodStartAt`, `periodEndAt` | Dates from the provider creation time and invoice window.       |
| `status`                                    | Nullable provider status.                                       |
| `currency`                                  | Invoice currency for all amounts.                               |
| `total`, `amountPaid`, `amountRemaining`    | Exact native `bigint` quantities in the currency's minor units. |

`createdAt` is not the native row creation time. Invoice periods describe the invoice window, not exact subscription service coverage.

Public `total` projects stored invoice `amount` and permits credits. Paid and remaining amounts are independent provider facts. `amountPaid` can include payments outside Stripe. Do not derive `amountRemaining` from `total - amountPaid`. Preserve nullable facts; do not invent zero amounts.

Reject negative paid or remaining amounts without clamping. This does not prohibit negative invoice totals for credits.

[[billingApi#Shared representations]] defines server types and host JSON encoding.

## Payment attention

Payment and finalization failures need an actionable result within the affected lifecycle operation.

Expose the existing usable payment or authentication continuation when available. Expose a useful finalization error or corrective action when finalization prevents collection. Do not invent an unusable payment link or treat a method update as settlement.

A failure event does not authorize another purchase, change captured intent, or remove future intent without the required consent. [[subscription#Renewal and payment failure]] separately governs existing access.

Capture each verified actionable condition once per invoice under [[activity#Activity kinds]], independently of best-effort invoice display. Retain the invoice ID and action type, not raw navigation URLs.

## Acceptance scenarios

These cases distinguish optional invoice display from required business acceptance and payment continuation.

| Scenario                                                         | Required observation                                                                                                                                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Draft deletion precedes a delayed invoice observation            | Preserve accepted deletion; do not restore or create the deleted summary.                                                                                                                         |
| An ordinary invoice event has no subscription attribution        | Synchronize its valid basic observation for the verified known Customer.                                                                                                                          |
| Display conversion fails during verified subscription acceptance | Preserve accepted business effects; report skipped conversion without promising eventual display refresh.                                                                                         |
| Another invoice observation accepts during provider acquisition  | Permit the coherent prepared snapshot after native Customer identity, ownership, destination, representation, and terminal-deletion checks. Do not report a skipped write as a confirmed refresh. |
| Authentication or invoice finalization fails                     | Expose available payment continuation or useful corrective action within the affected operation.                                                                                                  |

## Scope limits

Invoice observations establish neither payment nor accepted access. [[stripe#Verification by operation]] and [[subscription]] own those decisions.

The public surface adds no invoice-get method, independent payment API, or direct invoice create/pay/void methods. Use the [[stripe#Billing portal|provider portal]] and hosted payment pages for supported interactions.
