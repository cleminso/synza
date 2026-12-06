# Domain

This view defines valid billing relationships, decisions, and outcomes. It answers: what must remain true when billing state changes?

## Contents

The topic contracts own business rules. This index owns guidance for writing them.

- [Responsibility map](#responsibility-map)
- [[customers|Customers]] — Billing identity, ownership, and provider associations.
- [[catalog|Catalog]] — Features, plans, versions, groups, and plan feature terms.
- [[subscriptions|Subscriptions]] — Plan assignments and access transitions.
- [[purchases|Purchases]] — Captured selection intent, operation identity, replay, and retention.
- [[allowances|Allowances]] — Entitlements, consumption, balances, and reset rules.

## Responsibility map

Use this map to find concepts and actions. The action lookups include agreed targets, not only implemented operations, and link to their implementation ledgers.

| Responsibility | Main concepts | Action lookup |
| --- | --- | --- |
| Customers | Customer, profile, Free defaults, removal | [[customers#Actions]] |
| Catalog | Feature, Plan, Plan version, Group, inclusion terms | [[catalog#Actions]] |
| Subscriptions | Exact-version assignment, accepted coverage, confirmed future-purchase relation | [[subscriptions#Actions]] |
| Purchases | Captured selection intent, future target/boundary, request identity, retained outcome | [[purchases#Actions]] |
| Allowances | Entitlement, effective access, usage, balance, reset interval | [[allowances#Actions]] |

These responsibilities do not require separate services or one folder per concept. Purchase work belongs within Subscriptions; it does not introduce another billing entity.

[[billingReads#Financial responsibilities|Financial responsibilities]] covers basic invoices, payment verification, and saved methods.

## Rules

Describe the business decision before choosing its implementation.

- Use the [glossary](../../GLOSSARY.md) for term meanings; define relationships and rules here.
- State the intent, relevant facts, invariant, accepted outcome, and business refusal.
- Describe state transitions and which changes must happen together.
- Use concrete examples to distinguish valid and invalid outcomes.
- Keep storage layout, provider SDK details, and API syntax in their owning views.

## Related views

Link rules to their execution and integration contracts rather than copying them.

See [[lat.md/journeys/journeys.md|Journeys]] for actor-to-outcome flows, [[lat.md/architecture/architecture.md|Architecture]] for decision ownership and execution guarantees, and [[lat.md/interfaces/interfaces.md|Interfaces]] for requesting or observing outcomes.
