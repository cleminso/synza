# Domain

This view defines valid billing relationships, decisions, and outcomes. It answers: what must remain true when billing state changes?

## Contents

The topic contracts own business rules. This index owns guidance for writing them.

- [[customers|Customers]] — Billing identity, ownership, and provider associations.
- [[catalog|Catalog]] — Features, plans, versions, groups, and plan feature terms.
- [[subscriptions|Subscriptions]] — Plan assignments and access transitions.
- [[purchases|Purchases]] — Captured selection intent, operation identity, replay, and retention.
- [[allowances|Allowances]] — Entitlements, consumption, balances, and reset rules.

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
