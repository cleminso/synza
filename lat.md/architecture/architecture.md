# Architecture

This view assigns responsibilities and explains execution guarantees. It answers: who decides, verifies, accepts, and executes each action, and why?

## Contents

The topic contracts own architecture decisions and their rationale. This index owns guidance for writing them.

- [[boundaries|Boundaries]] — Host, Synza, Jazz, and provider responsibilities.
- [[application|Application composition]] — Application capabilities, explicit knowledge, and acceptance interfaces.
- [[authorization|Authorization]] — Caller identity, action authorization, and data permissions.
- [[storage|Storage]] — Authority, atomic acceptance, migrations, and resource ownership.
- [[deployment|Deployment]] — Database versus processor hosting, activation, and the selected runtime.
- [[schema|Billing schema]] — Core tables, shared encoding, quantity fields, and accounting queries.
- [[stripeSchema|Stripe schema]] — Provider records, projections, recovery fields, and lookups.
- [[stripeExecution|Stripe execution]] — Publication coordination, completion matching, and recovery responsibilities.
- [[minimalityAudit|Billing execution audit]] — Removed protocols, repeated work, and validation limits.

## Rules

Assign each guarantee to the component that can enforce it.

- Separate authentication, billing-action authorization, and read/write permissions.
- Identify authoritative state and distinguish local commit from accepted results.
- Separate local atomic changes from remote provider work. Neither implies rollback of the other.
- State who acquires, borrows, and releases each resource.
- Explain important choices through requirements, alternatives, and consequences.
- Link business rules and interface contracts; keep their definitions in their owning views.

## Related views

Use architecture to explain how the other views' contracts can be enforced.

See [[lat.md/domain/domain.md|Domain]] for valid decisions and atomic changes, [[lat.md/journeys/journeys.md|Journeys]] for responsibility crossings, and [[lat.md/interfaces/interfaces.md|Interfaces]] for caller-facing guarantees.
