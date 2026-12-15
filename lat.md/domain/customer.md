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
- [Delete a Customer](#delete-a-customer)
- [Identify HTTP requests](#identify-http-requests)
- [Acceptance scenarios](#acceptance-scenarios)

## Customer identity

Your application supplies a stable, non-empty Customer ID for the billed person or organization. IDs must be unique within the billing store. Customer methods use `id`; other billing commands use `customerId`.

## Create or update a Customer

`upsertCustomer` creates a missing Customer or updates an existing profile. It accepts profile changes and eligible Free defaults together.

```ts
await billing.upsertCustomer({
  id: "org_123",
  email: "billing@example.com",
  name: "Acme",
  metadata: { accountType: "organization" },
});
```

Omitted or undefined profile fields preserve their values. Supplied email and name replace values; empty strings clear them. Supplied metadata replaces the local map; an empty map clears it. Reject field-level null.

The call returns Customer state after local acceptance. Repeated or concurrent calls do not duplicate Customers or default assignments, refill allowances, or restart reset schedules.

With the [[catalog#Register Plans|example catalog]] published, a new `org_123` starts on Free with 100 daily credits and no premium model access.

[[customerLifecycle#Save acceptance]] defines atomic acceptance.

## Free defaults

Each `upsertCustomer` call assigns eligible default Free Plans without replacing existing billing work or refilling consumed allowances.

Use [[catalog#Choose default Plans]] for declaration-matching ready versions. Missing matching defaults grant nothing; paid defaults are never automatic. Ambiguous defaults cause refusal before writes.

Current subscriptions, scheduled selections, and conflicting unresolved billing block new defaults for their Group or Plan. Ended history alone does not block assignment.

An ineligible subscription can still block a default. Payment failure or scheduled cancellation does not trigger Free fallback.

[[subscription#Cancel and move to Free]] reuses these eligibility rules after verified termination. A new fallback starts at local acceptance, without backdating or restoring old balances.

## Synchronize with Stripe

Set `upsertProviderCustomer: true` to synchronize the Customer with Stripe after local changes are accepted. The option defaults to `false`.

Stripe failure or uncertainty does not undo accepted local changes or replace an existing Stripe link.

Only the accepted Stripe link can be a payment target.

[[stripe#Customer synchronization]] defines creation retries, ownership checks, and metadata merging. Ordinary HTTP identification does not request profile synchronization; the selected billing action can independently require a linked Stripe Customer.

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

`id`, `planId`, and `featureId` are public identifiers. Exclude internal assignment IDs, version numbers, counters, and provider records. Financial summaries remain separate under [[invoice#List invoices]] and [[paymentMethod#List payment methods]].

Return current assignments and confirmed future selections, not ended history or unresolved replacement targets. Scheduled entries are display projections, not assignments. `scheduledFor` reports the accepted boundary and does not guarantee activation.

`billingStatus` is the assignment's last accepted provider status, or null when unavailable or inapplicable. Future summaries grant no access; do not copy source status or periods to them. Assigned entries have null `scheduledFor`. Use Entitlements or `check()` for access, including [[subscription#Trial access]].

Billing-period dates are the last accepted observation for the Stripe item corresponding to that assignment. Return null when unavailable or not applicable. Do not guess from another item or combine unrelated periods.

`interval` and `intervalCount` describe the applied cycle on an assigned entry and the confirmed future cycle on a scheduled entry. Both are null for Free Plans. A monthly assignment switching to quarterly shows `month, 1` and `month, 3` respectively until the switch takes effect.

`cancellationScheduledFor` is the assignment's accepted End cutoff, or null if none exists. Use the same cutoff for both [[stripe#Verification by operation#Lifecycle changes|Stripe cancellation forms]]. A pending request, ordinary period end, or scheduled paid replacement alone sets no cancellation date. Scheduled entries return null.

After accepted [[subscription#Resume]], show no cancellation date and omit any withdrawn scheduled entry, including a selected Free fallback. These display fields do not establish access or determine allowance resets.

Return currently eligible Entitlements from subscriptions and accepted purchases, including exhausted metered allocations with zero remaining. Exclude superseded, previous-period, and not-yet-active allocations. Apply [[entitlement|eligibility rules]], not membership in the returned subscription list alone.

Evaluate [[entitlement#Reset recurring allowances|current allowance periods]] consistently with the summary. Reading a summary need not persist a reset and does not consume units. Reads perform no Customer setup, provider synchronization, or other billing mutation.

For resetting allocations, `limit` is the assigned recurring allowance. Purchased metered allocations return their granted `limit` and `remaining`, without reset fields. Boolean presence represents eligible access without quantity fields.

[[purchase#Read purchases]] owns purchase reads. Do not add purchases to `subscriptions` or invent expiry fields. [[subscription#Change a Plan#Replacement allowances]] owns Fresh replacement and carryover rules.

Project stored `balance` and `nextResetAt` into public `remaining` and `resetAt` after evaluating the current period.

## Delete a Customer

`deleteCustomer` confirms cleanup of the linked Stripe Customer, if present, then atomically deletes local operational records. An absent Customer returns not found.

```ts
await billing.deleteCustomer({ id: "org_123" });
```

Return `{ success: true }` only after confirmed local deletion. If provider cleanup fails or is uncertain, `deleteCustomer` leaves local records unchanged. If local deletion fails after provider cleanup, report failure.

Each `deleteCustomer({ id })` call targets the Customer that owns the public ID when the call resolves it. A new call is a new deletion request, not a replay. The host must prevent ID reuse until deletion is resolved and outstanding retries have stopped.

Remove the profile, assignments, entitlements, purchases, and Customer-owned provider records. Preserve [[webhookProcessing#Retention and removal|webhook receipts]] for duplicate detection and terminal protections. Keep the shared catalog, unrelated Customers, and selected activity under [[activity#Retention and deletion]].

Billing calls are not paused during deletion. Remote work may finish during cleanup and is not reversed. Cleanup covers the linked Stripe Customer and its active subscriptions, not unlinked Stripe Customers, refunds, or invoice settlement.

Stripe cleanup alone does not revoke local access. If local deletion fails, apply the usual [[entitlement#Check Feature access|eligibility rules]] until local deletion succeeds. An accepted status change or cutoff can still stop access.

Reusing a deleted public ID creates a new internal Customer record. Late results and notifications cannot recreate the deleted record or modify its replacement. A new Delete call with that ID can delete the replacement.

[[customerLifecycle#Delete acceptance]] defines identity checks and continuation after interruption or uncertain acceptance. [[stripe#Customer deletion]] defines provider cleanup.

## Identify HTTP requests

Configure `identify` for Customer HTTP commands. It authenticates the caller, selects the Customer, and authorizes the requested action.

Resolve a user or organization from the authenticated session. Check permission for the requested billing action, not just membership in that organization. Return the selected Customer's ID and optional authoritative profile. Return `null` for an unauthenticated request.

Authorized HTTP commands can initialize the resolved Customer and Free defaults without a separate browser setup call. Destination approval precedes writes. A client-supplied Customer ID must exactly match the resolved ID before any Customer writes or provider effects.

Trusted server billing commands bypass `identify`. Supply an authorized `customerId` and call `upsertCustomer` first if the Customer does not exist.

[[billingApi#Customer resolution]] defines callback inputs and errors. [[authorization#Host boundary#HTTP controls]] defines request protection. [[openCustomerPortal]] defines portal access.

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
