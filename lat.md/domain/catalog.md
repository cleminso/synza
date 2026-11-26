# Catalog

The catalog defines reusable Features, Plans, and versioned offer terms. It describes what is offered, not a Customer's allocations or remaining balance.

## Table of contents

The model separates catalog terms from customer state.

- [Actions](#actions)
- [Features](#features)
- [Plans and feature terms](#plan-feature-terms)
- [Pricing, currency, and amount units](#pricing-currency-and-amount-units)
- [Tax treatment](#tax-treatment)
- [Plan versions and publication](#version-publication)
- [Purchase version selection](#purchase-version-selection)
- [Groups and defaults](#groups-and-defaults)
- [Catalog validation](#catalog-validation)
- [Related work](#related-work)

## Actions

These actions include agreed publication and selection behavior. The [Catalog ledger](../../todo.md/catalog.md) tracks implementation and interface limits.

| Action | Business result | Owning contract |
| --- | --- | --- |
| Declare and validate offers | Establish reusable Features and valid Plan terms before writes. | [[catalog#Catalog validation]], [[declarations]] |
| Retain exact Plan versions | Preserve commercial and inclusion terms without migrating assignments. | [[catalog#Version publication]] |
| Publish provider resources | Establish matching provider mappings for paid versions. | [[provider#Dedicated integrations]], [[stripe#Catalog publication]] |
| Accept purchase readiness | Make complete versions selectable while preserving Group/default constraints. | [[catalog#Purchase version selection]] |
| Select a purchase version | Select the highest-numbered ready version for new work. | [[catalog#Purchase version selection]] |
| Reconcile interrupted publication | Establish the original provider result without assuming noncreation. | [[stripeExecution#Completion and recovery#Catalog recovery limits]] |

## Features

A Feature identifies a capability independently of the Plans that offer it.

- A Boolean Feature represents an enabled or disabled capability.
- A metered Feature represents a capability whose consumption is measured in units.
- Define a Feature once and reuse its identity across Plans. Plan-specific limits do not create different Features.
- A Feature ID has one kind. Changing the kind requires a new Feature ID; existing Feature semantics must not be reinterpreted.
- Define the accounting unit of a metered Feature explicitly. Default report amount `1` means one whole unit. Do not silently rescale that meaning to avoid fractional input.

Feature availability is not Caller authorization. [[authorization|Authorization]] owns who may act for a Customer.

## Plan feature terms

A Plan packages Features and pricing. Each Plan version captures the terms of its included Features.

- Metered inclusions require a positive safe-integer numeric limit and a reset interval of `day`, `week`, `month`, or `year`. Different Plans can give the same Feature different terms.
- The limit and reset interval belong to the Plan version, not the reusable Feature identity. [[allowances#Renewal|Renewal]] replaces unused units at each eligible reset without a policy selector.
- Each target metered inclusion can select its [[allowances#Replacement policies|replacement policy]]. This controls entry from another assignment, not renewal. Replacement policy belongs to the target Plan version; the transition Caller does not select it. Omitted replacement policy means Fresh. Continue is opt-in. Resolve that default before version comparison or publication.
- Boolean inclusions provide access without a metered balance and accept no allowance configuration.
- A metered limit is an allowance, not a unit usage price. Reporting consumption does not itself request a provider charge.
- [[allowances|Customer entitlements]] hold individual allocations. Effective access and available balance are derived from eligible allocations, not stored in the catalog.

For example, Pro can include 2,000 token credits per monthly reset and Boolean Exports access. These are illustrative offer terms, not registered Synza Plans or a definition of the reset boundary.

See [[declarations|Declarations]] for the Feature and Plan API.

## Pricing, currency, and amount units

Plans are Free or have a fixed recurring price. Paid prices are separate from Feature allowances.

- Omit the price for a Free Plan. Explicit numeric zero is rejected; Free Plans have no currency.
- Paid amounts use major currency units, must be positive, and must not exceed `999999.99`.
- Paid billing intervals are `month` or `year`.
- One configured currency applies to paid declarations per Synza instance: `usd` or `eur`, defaulting to `usd`. This is a catalog setting, not a Stripe-specific domain rule.

For example, `19` means 19 units of the configured currency, not 19 cents.

The billing interval describes charge recurrence. A Feature's reset interval describes allowance renewal. Matching interval names do not establish matching boundaries.

Normalize a paid amount once to whole cents: multiply the major-unit amount by 100 and round to the nearest integer, with exact ties rounded upward. Extra decimal places are rounded, not rejected. Reject a normalized amount of zero, even if the input was positive. Example: `Number.round(amount * 100, 0)`.

Use the normalized price consistently for comparisons, version creation, and provider requests. This defines price normalization, not the database representation.

## Tax treatment

Each paid Plan version captures its resolved tax-inclusive or tax-exclusive treatment from the merchant's configured tax policy.

Resolve treatment before version comparison and publication. Do not infer it from the amount. If it cannot be resolved, block paid publication rather than guess.

A change in resolved treatment creates a new version. Retained versions keep their captured treatment. [[stripe#Catalog publication|Stripe publication]] owns provider setting resolution and Price matching; this policy does not enable automatic tax calculation.

## Version publication

Publishing a new plan version does not automatically migrate existing subscriptions.

Each [[subscriptions|Subscription]] references one exact plan version. A later declaration does not redirect that reference.

Each logical Plan has increasing version numbers. Assign the next number when creating a version; publication retries retain that number.

Distinguish a logical Plan from its exact version. Initial allocations and subsequent resets use the assigned version's Feature terms, not another version's current declaration.

Create a new version when any of these terms change:

- Group membership or default status.
- Normalized price, currency, or billing interval.
- Resolved tax treatment.
- Included Features or their inclusion terms, including limits, reset intervals, and replacement policies.

Inclusion order does not matter. Name-only changes update display metadata without creating a version. Changes that normalize to the same price do not create a price-based version.

Retain all catalog versions, including versions with no remaining billing references. Do not automatically prune versions. Their commercial terms must not be silently reinterpreted; display names need not be immutable.

Changing the configured currency can leave historical assignments in the previous currency alongside current declarations in the new currency. This does not add simultaneous multi-currency declarations. Publication changes no existing assignment. Same-Plan selection preserves its currency; selecting a different Plan follows [[subscriptions#Cross-currency replacement|currency replacement]].

[[provider#Dedicated integrations|Dedicated integrations]] own provider resource publication and mapping details, not the meaning of a Plan version. [[stripe#Catalog publication|Stripe publication]] tracks its concrete mapping questions.

## Purchase version selection

For new purchases, the current version is the highest-numbered purchase-ready published version of the logical Plan, not merely the latest declaration.

Omitting a Plan from later declarations does not delete retained versions, revoke purchase readiness, or withdraw it from new purchases. Declaration presence is not an additional sale gate. [[customers#Free defaults|Customer setup]] still owns configured Free-default initialization.

Capture the exact target version and its terms before creating Checkout. Completion and retries use that captured version, even if another version becomes current.

Making versions current must preserve the [[catalog#Groups and defaults|Group/default constraints]]. Publication completion order does not replace version-number order.

[[subscriptions#Plan selection|Subscriptions]] owns ordinary same-Plan reselection. [[catalog#Version publication|Version publication]] owns existing assignment references and historical retention. [[stripe#Catalog publication|Stripe publication]] owns its purchase-readiness verification.

See [[stripe#Catalog publication#Acceptance examples|Stripe publication examples]] for Checkout across publication, including shared Prices.

## Groups and defaults

Groups are optional. Plans within a Group are alternatives; Plans in different Groups can coexist for a Customer.

Ungrouped Plans have no implicit replacement group. Different ungrouped Plans can coexist; [[subscriptions#Purchase occupancy|purchase occupancy]] prevents independent copies of the same logical Plan across versions and Group changes.

Eligible allocations from coexisting Plans contribute according to [[allowances|allowance rules]]. Group membership does not itself grant access or permission to change a subscription.

A default requires a Group, and each Group permits at most one default. Paid defaults may be declared but are not automatically assigned.

Configured Free defaults feed [[customers#Free defaults|Customer setup]]. That contract owns initialization, occupied groups, repeated setup, and ended history; do not redefine those rules here.

## Catalog validation

Reject invalid catalog declarations before persistence or provider work. These rules do not impose a format on opaque Customer IDs.

- Plan and Feature IDs contain 1–64 lowercase letters, digits, underscores, or dashes: `[a-z0-9_-]+`.
- Reject duplicate Plan IDs within a catalog.
- Reject duplicate Feature inclusions within one Plan, even when their kinds or terms match.
- Reject conflicting Feature kinds for the same ID, including a conflict with an existing registered Feature.

Validate inclusion limits, reset intervals, and [[allowances#Replacement policies|replacement policies]] before comparing or publishing versions. Do not drop rejected parameters to make a declaration valid.

## Related work

Catalog behavior is agreed. Remaining work belongs to these owners.

- [[allowances#Deferred analytics|Allowances]] records historical analytics as out of scope. [[billingApi#Allowance results|Billing API]] owns current allowance result aggregation.
- [[subscriptions|Subscriptions]] owns requested changes between assignments, including Group changes.
- [[stripe#Implementation research|Stripe research]] establishes billing-term evidence; [[stripeExecution|Stripe execution]] owns coordination.
- [[declarations#Interface completion|Declarations]] owns declaration signatures, policy-field types, and validation-error details.
- [[setup#Interface completion|Setup and lifecycle]] owns configuration assembly.
