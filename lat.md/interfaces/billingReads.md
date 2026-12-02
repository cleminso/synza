# Billing reads

Customer and financial queries return accepted local billing observations. They do not create Customers, synchronize providers, or establish current provider truth.

## Table of contents

Read query inputs before summary shapes and financial observations.

- [Customer queries](#customer-queries)
- [Customer summaries](#customer-summaries)
- [Financial responsibilities](#financial-responsibilities)
- [Financial reads](#financial-reads)
- [Shared contracts](#shared-contracts)

## Customer queries

These server-only methods use the shared [[billingApi#Execution surfaces|Promise and Effect surfaces]] and [[billingApi#Shared errors|error contract]].

| Method | Result |
| --- | --- |
| `billing.getCustomer({ id })` | Return the Customer with subscription and Entitlement summaries, or `null` if missing. Do not create a Customer. |
| `billing.listCustomers({ limit, offset, planIds })` | Return `{ data, total, hasMore, limit, offset }` for a paginated, optionally filtered Customer list. |

List input is optional. `limit` defaults to `50` and must be a positive integer; `offset` defaults to `0` and must be a non-negative integer. Validate these inputs. `data` contains Customer details and summaries; `total` counts matching Customers before pagination, and `hasMore` indicates whether matching results remain after this page. No matches return an empty `data` array with `total: 0` and `hasMore: false`.

Order Customers by public ID ascending. Count matching Customers before selecting the page. Read summaries only for that page.

A nonempty `planIds` filter matches Customers with a current Subscription to any listed logical Plan. Scheduled targets do not match; omitted or empty `planIds` applies no Plan filter. Current assignment does not itself prove payment or access.

Get and list read local Customer state and summaries. They do not perform Customer setup or provider synchronization. Financial observations remain separate from Customer get/list results.

Read-only consumers validate the native facts needed for their result. They do not require a complete pending transport body, obsolete profile snapshot, or unrelated action evidence.

Where source attribution is needed, derive it from the unique accepted source owner and immutable applied terms. Pending request copies or outcome labels do not establish accepted billing facts.

Backend-only queries trust the calling application. Pagination and Plan filters are not access controls. [[authorization#Native data access|Authorization]] owns responsibility for exposing results to untrusted clients.

## Customer summaries

`getCustomer` returns `CustomerSummary | null`; `listCustomers` returns these summaries in `data`. Read accepted local state, not raw provider or recovery records.

```ts
type CustomerProfile = {
  readonly email?: string | undefined;
  readonly name?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
};

type CustomerSummary = CustomerProfile & {
  readonly id: string;
  readonly subscriptions: ReadonlyArray<SubscriptionSummary>;
  readonly entitlements: ReadonlyArray<EntitlementSummary>;
};

type SubscriptionSummary = {
  readonly planId: string;
  readonly phase: "assigned" | "scheduled";
  readonly billingStatus: string | null;
  readonly scheduledFor: Date | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean | null;
};

type ResetInterval = "day" | "week" | "month" | "year";

type EntitlementSummary =
  | {
      readonly featureId: string;
      readonly kind: "boolean";
    }
  | {
      readonly featureId: string;
      readonly kind: "metered";
      readonly limit: bigint;
      readonly resetInterval: ResetInterval;
      readonly resetAt: Date;
      readonly remaining: bigint;
    };
```

`id`, `planId`, and `featureId` are public identifiers. Exclude internal assignment IDs, version numbers, counters, and provider records. Financial summaries remain separate.

Return current and scheduled assignments, not ended history. Phase does not establish payment or access eligibility. `scheduledFor` is the accepted planned boundary, not guaranteed activation; it is null for assigned entries or unavailable evidence.

`billingStatus` is the assignment's last accepted provider status, or null if unavailable or inapplicable. Shared provider IDs do not justify copying source status to scheduled targets. Use Entitlements or `check()` for access; displaying `trialing` does not enable trial access.

Billing-period dates are the last accepted observation for the Stripe item corresponding to that assignment. Return null when unavailable or not applicable; do not guess from another item or combine unrelated periods. `cancelAtPeriodEnd` is the last accepted Stripe setting: true, false, or null when not established or not applicable. Pending requests do not establish that setting. These fields do not define access coverage or allowance resets.

Return currently eligible Entitlements, including exhausted metered allocations with zero remaining. Exclude superseded, previous-period, and not-yet-active allocations. Apply [[allowances|eligibility rules]], not membership in the returned subscription list alone.

Apply [[storage#Allowance evaluation|lazy renewal]] inside the same accepted transaction as the summary. This maintenance does not consume units. Do not maintain allocations for Customers whose removal is in progress.

Metered `limit` is the assigned recurring allowance; `remaining` is the allocation's current available units. Boolean presence represents eligible access and has no quantity fields. Do not add carryover, expiry details, or derived usage. Continue retains scoped consumption under [[allowances#Replacement policies|replacement rules]]; it does not roll unused units into another period.

## Financial responsibilities

These actions distinguish provider observations, settlement evidence, and host navigation. They include agreed targets; the linked ledgers own implementation status.

| Responsibility | Concepts and actions | Owning contract | Implementation tracking |
| --- | --- | --- | --- |
| Invoice observations | Record basic invoice summaries and terminal draft deletion. | [[stripeNotifications#Notifications and reconciliation]], [[stripeSchema#Stripe tables#Invoice summary]] | [Stripe execution](../../todo.md/stripeExecution.md) |
| Payment verification | Correlate the accepted provider payment outcome with the intended operation, terms, and period. | [[subscriptions#Qualifying settlement]], [[stripe#Payment coverage evidence]] | [Subscriptions](../../todo.md/subscriptions.md), [Stripe execution](../../todo.md/stripeExecution.md) |
| Saved-method observations | Record selected instrument details and terminal detachment. | [[stripeNotifications#Notifications and reconciliation]], [[stripeSchema#Stripe tables#Saved payment method]] | [Stripe execution](../../todo.md/stripeExecution.md) |
| Payment-default observations | Record Customer invoice defaults and Subscription defaults separately. | [[stripeNotifications#Notifications and reconciliation]] | [Stripe execution](../../todo.md/stripeExecution.md) |
| Financial queries | List local invoice and saved-method summaries without refreshing the provider. | [[billingReads#Financial reads]] | [Billing API](../../todo.md/billingApi.md) |
| Portal navigation | Ensure the provider association and return a portal URL without accepting billing activation. | [[openCustomerPortal]], [[stripe#Financial records and host interaction]] | [Billing API](../../todo.md/billingApi.md) |

Invoice allocations and independent payment inspection are outside the public surface. [[billingApi#Client commands|Billing commands]] and [[setup|Setup]] own public execution and initialization targets.

## Financial reads

These agreed server methods return the last accepted local Synza/Jazz observation. They perform no Customer setup or Stripe calls.

| Method | Result |
| --- | --- |
| `billing.listInvoices({ customerId, limit, offset })` | A page of basic invoice summaries. |
| `billing.listPaymentMethods({ customerId, limit, offset })` | A page of saved-payment-method summaries, excluding verified detached associations. |

`customerId` is required and scopes every lookup. Require an existing Customer; a missing Customer fails rather than returning an empty page or creating one. Trusted server calls rely on host authorization. The host controls any exposure to untrusted clients under [[authorization#Native data access|data-access rules]].

Both methods return `{ data, total, hasMore, limit, offset }`. Optional `limit` defaults to `50` and must be a positive safe integer. Optional `offset` defaults to `0` and must be a non-negative safe integer. `total` counts matching local records before pagination. No matches return `data: []`, `total: 0`, and `hasMore: false`. An offset beyond the last page returns empty data with the actual total.

Order invoices by `createdAt` descending, then `invoiceId` ascending. Omit verified deleted drafts from the visible list without discarding needed deletion evidence. Order payment methods by `paymentMethodId` ascending. Pagination reads accepted local state; it does not freeze that state across calls.

Return the [[stripeSchema#Stripe tables|selected summaries]], not raw provider records or payment allocations. These are observations, not proof of current Stripe state or accepted access.

Return money as native `bigint` in the currency's minor units, with the invoice currency. Preserve nullable facts; do not invent zero amounts. [[stripeSchema#Stripe tables#Invoice summary|Invoice fields]] distinguish total, paid, and remaining amounts. Hosts own JSON encoding in their routes; these methods add no HTTP read endpoint or generic codec.

The initial surface adds no invoice-get method or independent payment API. It adds no direct invoice create/pay/void, set-default, detach, or payment-method setup methods. Use the [[stripe#Financial records and host interaction|provider portal and hosted payment pages]] for supported interactions.

## Shared contracts

Configured instances in both Jazz management modes expose these server methods on both execution surfaces. Public summary types are exported from `synza` and `synza/effect`. [Billing API work](../../todo.md/billingApi.md) owns acceptance evidence and validation limits.

[[billingApi|Billing API]] owns shared execution, errors, mutations, and current allowance checks. [[customers|Customers]] owns identity, profile, setup, and removal policy. [[stripeNotifications|Stripe notifications]] owns the selected observation-refresh inputs; these reads do not trigger a fresh provider observation.
