# Invoices

The provider issues Invoices and collects payment. Synza displays finalized Invoices from local observations.

## Contents

Use these tasks for invoice observations and reads, not payment or access decisions.

- [Synchronize invoice observations](#synchronize-invoice-observations)
- [List invoices](#list-invoices)
- [Invoice summaries](#invoice-summaries)
- [Payment attention](#payment-attention)
- [Acceptance scenarios](#acceptance-scenarios)
- [Scope limits](#scope-limits)

## Synchronize invoice observations

Keep one coherent summary per external Invoice in the configured provider scope. Use [[webhook#Supported events]] without provider requests for display. History can be incomplete or stale.

| Observation | Display decision |
| --- | --- |
| Finalization unverified, including a draft | Skip. Never replace a finalized summary. |
| Unknown Customer association | Skip. Do not create a Customer. |
| Conflicting ownership | Never transfer an Invoice. Apply [[webhook#Duplicates, ordering, and retries]]. |
| Invalid amount or date | Report skipped conversion, not a confirmed refresh. |
| Verified owner and finalized snapshot | Accept under the ordering rule below. No Subscription link or settlement required. |

At acceptance, verify the original native Customer and compare provider event timestamps for this Invoice. Ignore older observations. Accept ties in either order. Advance the timestamp even if the public summary is unchanged.

| Concept | Authority | Limit |
| --- | --- | --- |
| Invoice | Provider billing record | Finalization alone does not prove settlement. |
| Payment evidence | Integration verification for the original obligation | A billing decision can proceed independently of a missing, invalid or stale summary. |
| Display | Accepted local Invoice summary | Does not establish payment or access. A failed event does not reverse accepted billing changes. |

See [[webhookProcessing#Receipt and effect acceptance]] for combined billing and Invoice updates and [[webhook#invoice.updated]] for host notification.

## List invoices

`billing.listInvoices({ customerId, limit, offset })` returns a page of accepted local invoice summaries on the server.

`customerId` is required and scopes every lookup. Require an existing Customer; a missing Customer fails rather than returning an empty page or creating one. Do not run Customer setup or call Stripe.

Exclude previously stored drafts and other records without established finalization before counting or paging. Apply [[billingApi#Financial query pagination]]. Order by `createdAt` descending, then `invoiceId` ascending.

## Invoice summaries

`InvoiceSummary` contains only the public fields below. It excludes provider event timestamps and internal identities.

| Public fields                               | Meaning                                                         |
| ------------------------------------------- | --------------------------------------------------------------- |
| `invoiceId`                                 | External invoice identifier.                                    |
| `number`, `description`, `hostedUrl`        | Nullable printed invoice label, description, and hosted URL.    |
| `createdAt`, `periodStartAt`, `periodEndAt` | Dates from the provider creation time and invoice window.       |
| `status`                                    | Nullable provider status.                                       |
| `currency`                                  | Invoice currency for all amounts.                               |
| `total`, `amountPaid`, `amountRemaining`    | Exact native `bigint` quantities in the currency's minor units. |

`createdAt` is not the native row creation time. Invoice periods describe the invoice window, not exact subscription service coverage.

Paid and remaining amounts are independent provider facts. `amountPaid` can include external payments. Do not derive `amountRemaining` from `total - amountPaid`. Preserve nullable facts; do not invent zero amounts.

Reject negative paid or remaining amounts without clamping. This does not prohibit negative invoice totals for credits.

[[billingApi#Shared representations]] defines server types and host JSON encoding.

## Payment attention

The affected operation owns the result. See [[subscription#Subscription results]] for interaction and [[webhook#Failure results]] for asynchronous failures.

## Acceptance scenarios

These cases distinguish Invoice history from payment and access decisions.

| Scenario | Result |
| --- | --- |
| A stored draft precedes a finalized Invoice in sort order | Only the finalized Invoice counts and occupies a page slot. |
| A newer identical snapshot precedes an intermediate, different snapshot | Keep the newer observation. Do not regress the summary. |
| A finalized Invoice has an invalid display amount | Skip the summary. Evaluate payment and access using independent evidence. |
| An Invoice update fails after another event activated access | Preserve the assignment and remaining allowances. |

## Scope limits

Invoice observations establish neither payment nor accepted access. [[stripe#Verification by operation]] and [[subscription]] own those decisions.

Use the provider's hosted page or [[stripe#Billing portal|portal]] for payment and PDF access. A stored URL can expire. Synza adds no Invoice get, create, pay, void or PDF endpoint.
