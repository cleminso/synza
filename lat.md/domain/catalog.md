# Plans and Features

Define Features once, include them in Plans, and publish the offers. New purchases and Free defaults use published terms matching the host's declarations.

## Contents

Start with declarations, then publish them before offering them to Customers.

- [Actions](#actions)
- [Define Features](#define-features)
- [Include Features in Plans](#include-features-in-plans)
- [Define Plans](#define-plans)
- [Set prices and billing cycles](#set-prices-and-billing-cycles)
- [Group Plans](#group-plans)
- [Choose default Plans](#choose-default-plans)
- [Register Plans](#register-plans)
- [Validate declarations](#validate-declarations)
- [Publish and update Plans](#publish-and-update-plans)
- [Examples](#examples)

## Actions

Declarations define offers; publication makes matching versions available.

| Concept | What it establishes |
| --- | --- |
| Declaration | The host's intended Plans, Features, prices and inclusions. |
| Plan version | Exact retained terms. A version number does not decide which offer to select. |
| Offer | The matching terms for a new selection, including the requested billing choice when paid. |
| Recurring price | Exact version, currency, amount in cents, interval, count and payment reference. Different versions can share a reference. |
| Readiness | Whether the selected terms and required billing reference are available locally. This does not prove remote availability. |

```text
New selection → Match the published version and requested cycle ─┐
Continuation  → Load the retained version and selected cycle ────┴→ Resolve the same recurring price fields
```

See [[catalog#Publish and update Plans#Purchase selection]]. A continuation does not require the current offer to match.

| Action                     | Business result                                                                               | Owning contract                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Declare offers             | Define valid Features, Plans, prices, and inclusions.                                         | [[catalog#Define Features]], [[catalog#Validate declarations]]                            |
| Publish offers             | Synchronize missing terms and billing references. | [[catalog#Publish and update Plans]], [[publishCatalog]] |
| Select offers and defaults | Use matching ready terms without changing existing billing.                                   | [[catalog#Publish and update Plans#Purchase selection]], [[catalog#Choose default Plans]] |

## Define Features

A Feature is a reusable capability: Boolean access or metered units.

The examples use a coding assistant inspired by [OpenCode Go](https://opencode.ai/console/go). The Customer is workspace `org_123`. Credit amounts are illustrative. The host sets the credit cost per request.

```ts
const premiumModels = feature({ id: "premium_models", kind: "boolean" });
const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
```

Boolean Features have no balance. Metered Features require an explicit accounting unit.

A Feature's `kind` and `unit` are immutable. To change either or what one unit measures, declare a new Feature with a different public `id`. A new row UUID does not change the public `id`. Existing balances retain their original unit. Keep display wording separate.

Plan and Feature IDs use 1–64 characters: lowercase letters, digits, `_`, or `-`.

## Include Features in Plans

Call a Feature to create an inclusion. Limits and reset intervals belong to that inclusion, not the reusable Feature.

Boolean inclusions accept no allowance configuration, including `limit` or `reset`.

```ts
premiumModels();
credits({ limit: 1_000, reset: "month" });
```

Metered inclusions require a positive safe-integer limit. Recurring and Free inclusions also require a reset interval: `day`, `week`, `month`, or `year`. One-time inclusions use only `limit` and reject `reset`. Different Plans can offer different allowances for the same Feature.

Consuming allowances does not create usage charges. [[entitlement]] owns consumption and resets; [[subscription#Change a Plan#Replacement allowances]] owns replacement grants.

## Define Plans

Use `plan` to define Free, fixed recurring, and one-time paid offers.

```ts
const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 100, reset: "day" })],
});
```

Free Plans omit `prices` and have no currency; explicit zero is invalid.

## Set prices and billing cycles

Paid Plans require a nonempty `prices` list, even for one choice. Recurring choices share the Plan's inclusion terms.

Go and Go Plus include premium models. Credits reset monthly, even with yearly billing. Prices are in USD.

```ts
const go = plan({
  id: "go",
  group: "base",
  includes: [premiumModels(), credits({ limit: 1_000, reset: "month" })],
  prices: [
    { amount: 10, interval: "month" },
    { amount: 28.5, interval: "month", intervalCount: 3 },
    { amount: 55.5, interval: "month", intervalCount: 6 },
    { amount: 108, interval: "year" },
  ],
});

const goPlus = plan({
  id: "go_plus",
  group: "base",
  includes: [premiumModels(), credits({ limit: 4_000, reset: "month" })],
  prices: [
    { amount: 40, interval: "month" },
    { amount: 114, interval: "month", intervalCount: 3 },
    { amount: 222, interval: "month", intervalCount: 6 },
    { amount: 432, interval: "year" },
  ],
});
```

Recurring cycles use `month` or `year`. `intervalCount` is a positive integer, defaulting to `1`. Each `(interval, intervalCount)` pair selects one price. The amount covers the full cycle.

Reject singular `price` input, empty `prices`, and duplicate cycle pairs after applying the default count. Multiple choices require explicit [[subscription#New subscriptions#Billing cycle selection|cycle selection]]. Billing cycles and allowance resets are independent.

Paid amounts use major currency units, must be finite and positive, and must not exceed `999999.99`. One configured currency applies per Synza instance: `usd` or `eur`, defaulting to `usd`. Changing it does not migrate historical assignments or enable simultaneous multi-currency declarations.

Normalize amounts to cents before version matching, selection, or provider requests. Round to nearest, with exact positive ties upward: `1.005` becomes 101 cents. Reject positive inputs that round to zero. Retain and compare normalized amounts.

Price `interval` defaults to `once`. One-time Plans have one price and no `intervalCount`. Recurring and one-time offers use separate Plans.

```ts
const creditPack = plan({
  id: "credit_pack",
  prices: [{ amount: 10 }],
  includes: [credits({ limit: 1_000 })],
});
```

One-time Plans sell one unit by default. A host can explicitly permit a Customer-selected positive integer `quantity`. Omission means one. Reject other quantities without opt-in. The caller cannot set an arbitrary payment amount.

Quantity eligibility controls admission only. It does not create a Plan version or change an existing [[purchase#Buy a Plan|Purchase]]. It does not apply to Subscriptions. [[purchase#Grant access or units]] owns totals and grants.

## Group Plans

A Group contains mutually exclusive alternative subscription Plans, such as the `base` tiers above.

If supplied, `group` must be a string of 1–64 characters. Compare values exactly. Do not trim or change case.

Groups are optional. Plans in different Groups and distinct ungrouped Plans can coexist. Group changes affect new offers, not existing assignment terms, and cannot bypass [[subscription#New subscriptions#Plan selection|logical-Plan occupancy]].

Purchases occupy no subscription slot. [[purchase#Buy a Plan]] owns purchase coexistence, including within one Group.

## Choose default Plans

Each host can declare at most one Free Plan per Group. `default: true` enables automatic assignment. It does not control visibility or explicit selection.

| Declaration | Result |
| --- | --- |
| Grouped Free Plan with `default: true` | Assign automatically at eligible triggers. Allow explicit selection. |
| Grouped Free Plan with `default: false` or omitted | Explicit selection only. |
| Group with no Free Plan | No automatic assignment. |
| Second Free Plan in the same Group | Reject before writes. |
| Ungrouped Free Plan | Explicit Start only. |
| `default: true` on a paid or ungrouped Plan | Reject. |

At each [[customer#Free defaults|activation trigger]], use the current declaration and [[catalog#Publish and update Plans#Purchase selection|matching ready terms]]. Without a match, grant nothing. A declaration change does not replace existing assignments.

## Register Plans

Supply the declared Plans through the shared configuration's `plans` field. [[runtime#Integration configuration and lifecycle#Application configuration]] owns configuration assembly.

```ts
const plans = [free, go, goPlus, creditPack];
```

Synza infers Plan and Feature IDs from declarations. On both Promise and Effect instances, `typeof billing.$infer.planId` and `typeof billing.$infer.featureId` expose only configured IDs. Use `$infer` in types only. Direct server calls still accept historical IDs.

Use `createSynzaClient<typeof billing>()` with a type-only server import for typed browser calls.

## Validate declarations

Validate declarations synchronously without opening storage. Throw on invalid input.

- Reject duplicate Plan IDs and repeated Feature IDs within a Plan, even identical inclusions.
- Reject conflicting kinds or units for the same Feature ID across Plans.
- Check identifiers, prices, inclusion limits, reset intervals, and defaults.
- Reject `replacementPolicy`; replacement and renewal policies are fixed.

When retaining a Plan, reject conflicting Feature kinds or units before accepting that Plan or requesting its billing resources. Preserve existing balances.

## Publish and update Plans

[[publishCatalog]] describes administrative publication. Ordinary selection uses accepted offers without publishing or synchronizing them.

### Plan versions

Within a logical Plan, reuse the version with identical commercial terms, even if another version has a higher number.

| Compare | Effect on commercial identity |
| --- | --- |
| Group, included Feature identities, limits and resets | A difference changes the terms. |
| Free or paid, currency, complete set of billing choices and normalized amount per choice | A difference changes the terms, including adding or removing a cycle. |
| Inclusion order, price order, equivalent normalized amounts | No difference. |
| Default status, quantity permission, display name | Host policy or display only. |
| Publication readiness, provider references | Neither identifies the commercial terms. |

Assign increasing sequential numbers to distinct versions of each Plan. Gaps are allowed. Numbers identify terms for inspection, not publication occurrences, availability or selection priority.

Preserve published terms and all captured terms and references, including pending work. Unpublished, unreferenced terms need no permanent retention. Publication requires no occurrence history.

### Purchase selection

For new selections, match the invoking host's commercial terms exactly. Apply current admission and default policies separately. Never substitute another version or billing choice.

| State | Decision |
| --- | --- |
| Plan omitted or no exact match | Refuse new selection. Grant no default. |
| Free version | Require complete, accepted local terms. |
| Paid version | Require accepted terms and a provider billing reference for the requested choice. Other choices need not be ready. |

Capture the version and selected choice before provider payment work. Publication or omission does not revoke readiness, archive resources, change existing assignments or block continuation under [[subscription]] or [[purchase]].

## Examples

Different published terms cannot substitute for the host's declared offer.

| Input or state                                                                                                              | Expected result                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prices `1.005`, `1.01`, and `0.001`                                                                                         | The first two normalize to 101 cents and share price identity. Refuse the last before writes.                                                      |
| Duplicate Plan, repeated inclusion, invalid terms, or two Free Plans in one Group, even without defaults | Refuse before catalog or provider writes. |
| The `credits` unit changes from `credit` to `token` under the same ID                                                       | Reject publication. Preserve balances.                                                                                                             |
| Publish A → B → A → C for one Plan | Example numbers: v1 → v2 → v1 → v3. A host declaring A selects ready v1 while another can select ready v2. |
| Increase credits without changing the amount or cycle | Distinct versions can share a billing reference. Grant the captured allowance. |
| Enable `default: true` on a published grouped Free Plan | Use it at the next eligible trigger. Do not republish or change existing assignments. |
