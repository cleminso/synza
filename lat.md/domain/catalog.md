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

| Action                     | Business result                                                                               | Owning contract                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Declare offers             | Define valid Features, Plans, prices, and inclusions.                                         | [[catalog#Define Features]], [[catalog#Validate declarations]]                            |
| Publish offers             | Retain exact versions and make ready terms available; report partial or uncertain results. | [[catalog#Publish and update Plans]], [[publishCatalog]]                                  |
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

Recurring cycles use `month` or `year`. `intervalCount` is a positive integer, defaulting to `1`. Apply the [[stripe#Catalog publication|Stripe cycle limits]]. Each `(interval, intervalCount)` pair selects one price. The amount covers the full cycle.

Reject singular `price` input, empty `prices`, and duplicate cycle pairs after applying the default count. Multiple choices require explicit [[subscription#New subscriptions#Billing cycle selection|cycle selection]]. Billing cycles and allowance resets are independent.

Paid amounts use major currency units, must be finite and positive, and must not exceed `999999.99`. One configured currency applies per Synza instance: `usd` or `eur`, defaulting to `usd`. Changing it does not migrate historical assignments or enable simultaneous multi-currency declarations.

Normalize amounts to cents before version matching, selection, or provider requests. Round to nearest, with exact positive ties upward: `1.005` becomes 101 cents. Reject positive inputs that round to zero. Retain and compare normalized amounts.

A valid catalog amount can fall below [[stripe#Catalog publication|Stripe's minimum charge]].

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

Set `default: true` on a grouped Plan. A paid default may be declared, but only eligible Free defaults are assigned automatically.

Each host configuration can declare at most one default per Group. That default becomes effective for the host when a ready version matches its declaration. Other hosts' declarations and unmatched historical versions do not compete, even in a shared store.

Reject missing Groups or ambiguous defaults during publication and default selection.

New defaults use [[catalog#Publish and update Plans#Purchase selection|matching ready versions]], with Group, default, and inclusion terms from the same version. Missing matching Free defaults grant nothing.

Changing defaults does not change existing assignments. A selected Free replacement keeps its captured terms under [[subscription#Cancel and move to Free]]; it is not a new default selection.

[[customer#Free defaults]] owns initialization, occupied Groups, repeated setup, and ended history.

## Register Plans

Supply the declared Plans through the shared configuration's `plans` field. [[runtime#Integration configuration and lifecycle#Application configuration]] owns configuration assembly.

```ts
const plans = [free, go, goPlus, creditPack];
```

Synza infers Plan and Feature IDs from declarations. Use `createSynzaClient<typeof billing>()` with a type-only server import for typed browser calls.

## Validate declarations

Validate declarations synchronously without opening storage. Throw on invalid input.

- Reject duplicate Plan IDs and repeated Feature IDs within a Plan, even identical inclusions.
- Reject conflicting kinds or units for the same Feature ID across Plans.
- Check identifiers, prices, inclusion limits, reset intervals, and defaults.
- Reject `replacementPolicy`; replacement and renewal policies are fixed.

During publication, compare declared Features with retained Features before catalog writes or provider work. Reject conflicting kinds or units. Preserve existing balances.

## Publish and update Plans

Run `push` to publish declared offers. [[publishCatalog]] owns the sequence and results; [[catalogPublication]] owns local acceptance and concurrency; [[stripe#Catalog publication]] owns provider synchronization.

### Plan versions

Each logical Plan has increasing version numbers. Retain complete commercial and inclusion terms together.

Each `push` compares the declaration with the latest retained version of that Plan. Reuse it if the terms match. Otherwise, assign the next number, even if an older version matches.

Internal retries keep the version captured by that `push`. A new invocation compares terms again, even after a lost response.

Compare Group, default status, pricing choices, normalized amounts, currency, included Features, and inclusion terms. Match recurring prices by `(interval, intervalCount)` and compare the normalized amount for each cycle. Reordering recurring prices does not create a version.

Inclusion order, name-only changes, and normalized-equivalent prices do not create versions. Display metadata can change independently. Publication does not prune stored versions.

Existing assignments and pending selections keep their captured versions and terms. Shared provider Prices do not identify local Feature terms. [[subscription#New subscriptions#Plan selection]] and [[purchase]] own purchase capture.

### Purchase selection

For new purchases and Free defaults, select the highest-numbered ready version that matches the host's normalized commercial and inclusion terms.

If none matches, refuse the purchase or grant no default. Never substitute different terms.

Free versions need complete valid local terms. Paid versions also need accepted provider mappings for their declared billing choices. Each version can become ready independently, subject to default validity; publication may be partial.

Match versioned terms, not display names or inclusion order. Capture the exact version and selected cycle before provider purchase work.

Each host selects its declared terms, even when hosts share a store. Omitting a Plan blocks new purchases and defaults on that host, regardless of publication success.

Publication or omission does not change existing assignments or captured work, block renewal or same-Plan continuation, revoke readiness, or archive provider resources.

## Examples

Different published terms cannot substitute for the host's declared offer.

| Input or state                                                                                                              | Expected result                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prices `1.005`, `1.01`, and `0.001`                                                                                         | The first two normalize to 101 cents and share price identity. Refuse the last before writes.                                                      |
| Duplicate Plan, repeated inclusion, invalid terms, or two declared defaults in one Group                                    | Refuse before catalog or provider writes.                                                                                                          |
| The `credits` unit changes from `credit` to `token` under the same ID                                                       | Reject publication. Preserve balances.                                                                                                             |
| Publish terms A → B → A for one Plan                                                                                        | Retain versions 1, 2, and 3. Publishing A again reuses version 3.                                                                                  |
| Versions 1 and 3 match the declaration. Version 1 is ready.                                                                 | Select version 1 until version 3 is ready. Then select version 3 for new work only.                                                                |
| Two publishers submit identical new terms concurrently                                                                      | Accept one version. Record `catalog.plan_version_published` once when it becomes ready.                                                            |
| Inclusion order changes; then limits change with equal billing terms                                                        | Order alone creates no version. Changed limits create distinct local terms, even if a Price is shared.                                             |
| Declared terms have no stored match, or only different older terms are ready                                                | Refuse until matching terms are published; do not substitute older terms. Preserve existing assignments and captured work.                         |
| Hosts declare different terms or one omits the Plan                                                                         | Each host uses its own matching terms. Omission blocks only that host's new purchases/defaults; existing billing and captured work stay unchanged. |
| A new Free default has no matching ready terms, including after failed replacement publication; no Free target was captured | Grant no default or allocations. Preserve existing assignments and captured work.                                                                  |
| Group/default terms change, a historical version was default, or matching defaults conflict                                 | Use Group/default/inclusion terms from one matching version. Refuse ambiguity; do not bypass occupancy.                                            |
