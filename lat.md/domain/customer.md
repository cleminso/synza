# Customers

A Customer represents the person or organization whose billing your application manages. The host authorizes each action; Synza manages billing state and keeps Stripe links internal.

## Contents

Manage Customers with server methods or identify them for HTTP billing commands.

- [Customer identity](#customer-identity)
- [Create or update a Customer](#create-or-update-a-customer)
- [Free defaults](#free-defaults)
- [Synchronize with Stripe](#synchronize-with-stripe)
- [Get a Customer](#get-a-customer)
- [List Customers](#list-customers)
- [Customer summaries](#customer-summaries)
- [Prepare a payment method](#prepare-a-payment-method)
- [Set the Customer default payment method](#set-the-customer-default-payment-method)
- [Observe saved payment methods](#observe-saved-payment-methods)
- [List payment methods](#list-payment-methods)
- [Delete a Customer](#delete-a-customer)
- [Identify HTTP requests](#identify-http-requests)
- [Acceptance scenarios](#acceptance-scenarios)

## Customer identity

Your application supplies a stable, non-empty Customer ID for the billed person or organization. IDs must be unique within the billing store. Customer methods use `id`; other billing commands use `customerId`.

| Concept | Identifies or describes | Does not establish |
| --- | --- | --- |
| Public ID | The Customer named by the host | Ownership of earlier work after ID reuse |
| Native identity | The original Customer record bound to a billing obligation | Permission to act |
| Profile | Accepted Customer details | A change of owner |
| Provider association | The link to the corresponding provider Customer | Payment readiness or settlement |

## Create or update a Customer

`upsertCustomer` creates a missing Customer or updates an existing profile. It returns the accepted public profile (`Customer`), not a later observation or a billing summary.

```ts
await billing.upsertCustomer({
  id: "org_123",
  email: "billing@example.com",
  name: "Acme",
  metadata: { accountType: "organization" },
});
```

Omitted or undefined profile fields preserve their values. Supplied email and name replace values; empty strings clear them. Supplied metadata replaces the local map; an empty map clears it. Reject field-level null.

```ts
type Customer = CustomerProfile & { readonly id: string };
```

Use the same field rules for [[customer#Identify HTTP requests|HTTP profile refresh]]. Reapplying an unchanged profile has no commercial effect. Concurrent updates preserve omitted fields. For overlapping fields, the last accepted value wins.

Profile maintenance does not activate Plans, change allowances, synchronize provider data or build billing summaries. See [[customerLifecycle#Save acceptance]] and [[customer#Customer summaries]].

## Free defaults

Activate [[catalog#Choose default Plans|eligible Free defaults]] as Subscriptions without provider work. Reject ambiguous defaults before writes.

| Trigger | Result |
| --- | --- |
| Customer creation, including first use through Purchase or Portal | Assign matching published defaults. A missing match grants nothing and does not block creation. |
| Explicit Free Start after creation | Read the accepted assignments. Selecting the assigned default is a no-op. A different eligible selection is a separate change. |
| Creation with a paid Start | Keep any eligible Free default until paid activation, including during incomplete or abandoned Checkout. |
| [Verified paid termination](subscription.md#cancel-and-move-to-free) | Resolve the Group's current default only if no scheduled Free target remains. |
| Existing Customer Save, profile refresh or catalog publication | No automatic assignment. Use explicit Plan selection for existing Customers. |

Current assignments (even ineligible ones), scheduled selections and conflicting unresolved work block new defaults for their Group or logical Plan. Ended history alone does not. Payment failure or scheduled cancellation does not trigger fallback. Start new allowances at activation without backdating.

## Synchronize with Stripe

Set `upsertProviderCustomer: true` to synchronize the Customer with Stripe after local changes are accepted. The option defaults to `false`.

Stripe failure or uncertainty does not undo accepted local changes or replace an existing Stripe link.

A billing action can require a [[customerLifecycle#Provider association|provider association]] without requesting profile sync. Reuse does not refresh the provider profile. See [[stripe#Customer synchronization]].

## Get a Customer

`getCustomer` returns the local profile, Subscription summaries, and eligible Entitlement summaries, or `null` if the Customer is missing.

```ts
const customer = await billing.getCustomer({ id: "org_123" });
```

Get and list read Synza's saved state without contacting Stripe or changing billing.

[[customer#Customer summaries]] defines the returned fields. The host authorizes access and controls exposure to clients under [[authorization#Native data access]].

## List Customers

`listCustomers` returns `{ data, total, hasMore, limit, offset }`, ordered by public Customer ID ascending.

```ts
const page = await billing.listCustomers({
  limit: 50,
  offset: 0,
  planIds: ["go", "go_plus"],
});
```

Input is optional. `limit` defaults to `50`; require a positive safe integer. `offset` defaults to `0`; require a non-negative safe integer.

`planIds` matches any listed Plan through a current Subscription, not a scheduled target. Omitted or empty `planIds` applies no filter. A matching Subscription does not prove payment or access.

`total` counts matches before pagination; `hasMore` indicates matches after this page.

## Customer summaries

`getCustomer` returns `CustomerSummary | null`; `listCustomers` returns these summaries in `data`. Read accepted local state, not raw provider or recovery records.

Validate required native facts, without requiring pending transport bodies, obsolete profile snapshots, or unrelated action evidence. Derive attribution from the unique accepted owner and immutable applied terms, not request copies or outcome labels.

```ts
type CustomerProfile = {
  readonly email?: string | undefined;
  readonly name?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
};

type CustomerSummary = Customer & {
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
  readonly interval: "month" | "year" | null;
  readonly intervalCount: number | null;
  readonly cancellationScheduledFor: Date | null;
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
    }
  | {
      readonly featureId: string;
      readonly kind: "metered";
      readonly limit: bigint;
      readonly remaining: bigint;
    };
```

`id`, `planId`, and `featureId` are public identifiers. Exclude internal assignment IDs, version numbers, counters, and provider records. See [[invoice#List invoices]] and [[purchase#Read purchases]] for separate financial reads.

Show the last accepted assignments and confirmed future selections. Exclude ended history and unresolved targets. `scheduledFor` reports an accepted boundary, not activation. The summary cannot confirm current provider state or resolve an uncertain command.

`billingStatus` is the assignment's last accepted provider status, or null when unavailable or inapplicable. Future summaries grant no access; do not copy source status or periods to them. Assigned entries have null `scheduledFor`. Use Entitlements or `check()` for access, including [[subscription#Trial access]].

Billing-period dates are the last accepted observation for the Stripe item corresponding to that assignment. Return null when unavailable or not applicable. Do not guess from another item or combine unrelated periods.

`interval` and `intervalCount` describe the applied cycle on an assigned entry and the confirmed future cycle on a scheduled entry. Both are null for Free Plans. A monthly assignment switching to quarterly shows `month, 1` and `month, 3` respectively until the switch takes effect.

`cancellationScheduledFor` is the assignment's accepted End cutoff, or null if none exists. Use the same cutoff for both [[stripe#Verification by operation#Lifecycle changes|Stripe cancellation forms]]. A pending request, ordinary period end, or scheduled paid replacement alone sets no cancellation date. Scheduled entries return null.

| Confirmed action | Subscription summary |
| --- | --- |
| Paid Plan Change scheduled | Assigned source and scheduled target with the selected cycle and boundary. |
| Cycle Change scheduled | Two entries for the same Plan: assigned cycle and scheduled cycle. |
| Replacement requested but unconfirmed | Keep the last confirmed intent. Do not show the proposed replacement. |
| End without a target | Paid assignment with `cancellationScheduledFor`. No Free entry, even with a default. |
| End with a Free target | Also show Free as `scheduled`, with `scheduledFor` equal to the cutoff. |
| [Resume](subscription.md#resume) | Clear the cutoff and omit only the withdrawn target. An applied Change awaiting eligibility is not withdrawn. |

Return currently eligible Entitlements from subscriptions and accepted purchases, including exhausted metered allocations with zero remaining. Exclude superseded, previous-period, and not-yet-active allocations. Apply [[entitlement|eligibility rules]], not membership in the returned subscription list alone.

Evaluate [[entitlement#Reset recurring allowances|current allowance periods]] consistently with the summary. Reading a summary need not persist a reset and does not consume units. Reads perform no Customer setup, provider synchronization, or other billing mutation.

For resetting allocations, `limit` is the assigned recurring allowance. Purchased metered allocations return their granted `limit` and `remaining`, without reset fields. Boolean presence represents eligible access without quantity fields.

[[purchase#Read purchases]] owns purchase reads. Do not add purchases to `subscriptions` or invent expiry fields. [[subscription#Change a Plan#Replacement allowances]] owns Fresh replacement and carryover rules.

Return `remaining` and, for recurring allowances, `resetAt` for the effective period.

## Prepare a payment method

`addPaymentMethod({ customerId, successUrl, cancelUrl })` returns `{ url }` for hosted card setup. Require an existing linked Customer, not a Subscription, Purchase or charge. Return `NOT_FOUND` for a missing Customer or association.

Approve both [[billingApi#Return destinations]] before setup. Preserve Customer and Subscription preferences. The URL opens an interaction. Neither return, attachment, listing nor event order proves successful preparation. The host owns [[purchase#Host responsibilities|consent and enrollment]].

After interruption, the host can authorize another independent interaction. Do not reserve payment, grant access or track preparation completion. Use [[customer#Observe saved payment methods]] for display. A card may not appear on return or at all.

## Set the Customer default payment method

`setDefaultPaymentMethod({ customerId, paymentMethodId })` selects an attached card for the existing linked Customer. Return `NOT_FOUND` for a missing Customer, association or card not available to this Customer.

Require separate authorization even for the first card. The host decides whether to select it. Require neither a local observation nor a prior Synza setup. Return `{ status: "accepted" }` only on provider confirmation. This does not certify preparation or authorize a charge.

Change only the Customer preference. It can affect future invoices. Preserve Subscription overrides and original payment bindings. A competing change can supersede confirmation. After uncertainty, do not automatically repeat the selection. See [[stripe#Manage saved cards]].

## Observe saved payment methods

The provider owns instruments and preferences. Local observations support display only. They establish neither authorization, readiness nor settlement. Never use them to select or continue a payment.

Start empty. Accept one coherent summary per instrument from [[webhook#Supported events|verified observations]]. Updates can supply the first summary. Rely on ordinary redelivery and replay, not backfill or background synchronization. Coverage and freshness are not guaranteed.

Attribute observations to the original [[customerLifecycle#Provider association|accepted owner]]. Ignore unassociated display updates. Reject ownership conflicts. Neither case creates a Customer or blocks unrelated financial work.

Track one Customer preference independently of instrument summaries. Ignore demonstrably older observations of the same fact under [[stripe#Customer synchronization]]. Detachment is terminal even without a prior summary or known former owner.

| Observation | Required result |
| --- | --- |
| Preference and instrument arrive in either order | Show the match once both are present. Never infer a preference from attachment. |
| Preference information missing | Preserve the previous observation, if any. |
| Explicit clearance followed by an older preference | Keep the preference cleared. |
| Newer observation confirms unchanged details | An older update still cannot replace them. |
| Detachment precedes or overlaps attachment | Remove the summary. Never restore it or promote another instrument. |

## List payment methods

`billing.listPaymentMethods({ customerId, limit, offset })` returns an authorized server page of local observations. Require an existing Customer. Return `NOT_FOUND` if missing. Do not run Customer setup or contact the provider.

Apply [[billingApi#Financial query pagination]]. Order by `paymentMethodId` ascending. Exclude detached instruments. Return only:

| Fields | Meaning |
| --- | --- |
| `paymentMethodId`, `type` | External instrument identifier and observed type. |
| `cardBrand`, `cardLast4`, `cardExpMonth`, `cardExpYear` | Card details from one observation, all present or all null. |
| `isDefault` | Derived match with the observed Customer preference, not a Subscription preference or a promise of future use. |

No match on a page does not prove that the provider has no default.

## Delete a Customer

`deleteCustomer` confirms cleanup of the linked Stripe Customer, if present, then atomically deletes local operational records. An absent Customer returns not found.

```ts
await billing.deleteCustomer({ id: "org_123" });
```

Return `{ success: true }` only after confirmed local deletion. If provider cleanup fails or is uncertain, `deleteCustomer` leaves local records unchanged. If local deletion fails after provider cleanup, report failure.

Before deletion, the host must stop new financial work and resolve outstanding obligations. Each `deleteCustomer({ id })` targets the current owner of the public ID. A new call is not a replay. Follow [[authorization#Host boundary]] before reusing an ID.

Remove the profile, assignments, entitlements, purchases, and Customer-owned provider records. Preserve [[webhookProcessing#Retention and removal|webhook receipts]] for duplicate detection and terminal protections. Keep the shared catalog, unrelated Customers, and selected activity under [[activity#Retention and deletion]].

Delete does not pause billing or guarantee settlement, compensation, refunds or cancellation of outstanding financial work. [[stripe#Customer deletion|Stripe cleanup]] covers the linked Customer and its active subscriptions, not unused Customers.

Stripe cleanup alone does not revoke local access. If local deletion fails, apply the usual [[entitlement#Check Feature access|eligibility rules]] until local deletion succeeds. An accepted status change or cutoff can still stop access.

Reusing a deleted public ID creates a new internal Customer record. Late results and notifications cannot recreate the deleted record or modify its replacement. A new Delete call with that ID can delete the replacement.

[[customerLifecycle#Delete acceptance]] defines identity checks and continuation after interruption or uncertain acceptance. [[stripe#Customer deletion]] defines provider cleanup.

## Identify HTTP requests

The host authenticates the Caller, selects the Customer and authorizes the commercial effect through [[billingApi#Customer resolution|identify]]. Identification itself makes no Synza writes.

Validate the request and destinations, authorize the initial action, match any supplied ID and validate the profile before any write. Then initialize or refresh the Customer before evaluating the requested Plan, Purchase or transition.

| Authorized HTTP action | Missing Customer |
| --- | --- |
| Subscribe, Purchase by `planId` (with or without `requestId`), Portal | Create with supplied profile and [[customer#Free defaults]]. |
| Purchase by `purchaseId`, Cancel, Resume, Add payment method, Set the Customer default payment method | Return `NOT_FOUND`. Never create. |

Refresh supplied fields on an existing Customer under [[customer#Create or update a Customer]]. Setup needs no billing summary. An unknown Plan, a missing Purchase, a denied additional permission or a provider failure does not undo accepted setup. A rejected Plan can therefore leave a Customer with Free access.

Run the command for the accepted native Customer. If that Customer disappears, reject the command. Do not create another Customer or redirect the command to another owner.

Trusted billing commands bypass `identify` and do not implicitly refresh profiles. See [[billingApi#Customer resolution]].

## Acceptance scenarios

Failures can leave accepted local state or completed provider work. Verify these cases with the internal checks in [[customerLifecycle#Verification]].

| Request and state                                                                          | Required result                                                                                                                        |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Call `upsertCustomer` after consuming allowance in the same period                         | Keep the assignment, remaining units, and allowance clocks.                                                                            |
| Exhaust the 100 daily Free credits. Read the Customer after a reset, before any new usage. | Get, list, and `check` show 100 credits even if the stored balance is still zero.                                                      |
| Stripe creation succeeds but the response or saved Stripe link is uncertain                | Report uncertainty. A later call can create another Stripe Customer; accept at most one authoritative Stripe link.                     |
| Provider cleanup succeeds, then local deletion fails                                       | Report failure. An otherwise eligible assignment still grants access. Retry only while the public ID identifies the original Customer. |
| Delete response is lost                                                                    | Prevent ID reuse. If the Customer is absent, a new call returns not found, not proof of the earlier outcome.                           |
| Call `upsertCustomer` with a public ID reused after completed deletion                     | Create a new internal Customer record. Delayed old work changes nothing on that record.                                                |
