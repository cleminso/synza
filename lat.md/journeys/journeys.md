# Journeys

This view connects actors' goals to billing outcomes. It answers: what happens across the host, Synza, Jazz, and providers, including partial and uncertain outcomes? How does an actor reach an outcome?

## Contents

The topic contracts own end-to-end flows. This index owns guidance for writing them.

- [[setupCustomer|Set up a customer]] — Establish the billing identity needed for later actions.
- [[publishCatalog|Publish the catalog]] — Make validated offer versions purchase-ready and recover incomplete publication.
- [[removeCustomer|Remove a customer]] — Define removal scope and its billing consequences.
- [[openCustomerPortal|Open the customer portal]] — Authorize and obtain access to the provider portal.
- [[selectPlan|Select a plan]] — Request and continue a purchase or Plan change, including scheduled activation.
- [[reconcileSubscription|Reconcile a subscription]] — Verify existing coverage, renewal, payment failure, and supported external lifecycle changes.
- [[reportUsage|Report usage]] — Record an identified allowance-consumption attempt.

## Rules

Describe a goal and its outcome before specifying the sequence.

- Name journeys by intended outcomes, not CRUD methods.
- State the actor, goal, trigger, prerequisites, and completion condition.
- Show the main path, responsibility boundaries, and points of local acceptance or remote submission.
- Cover business refusals, partial success, and uncertain outcomes where relevant.
- Explain what can happen next, including replay or reconciliation when supported.
- Group related sequences by goal and lifecycle scope, not one file per provider event. Keep purchase and scheduled activation continuation in plan selection; keep existing-assignment reconciliation in its lifecycle journey.
- Link domain rules and interface contracts instead of repeating them. Keep implementation walkthroughs in source code.

## Related views

Use the other views to explain why each step is valid and what it guarantees.

See [[lat.md/domain/domain.md|Domain]] for decision rules, [[lat.md/architecture/architecture.md|Architecture]] for responsibility and consistency boundaries, and [[lat.md/interfaces/interfaces.md|Interfaces]] for input, output, and failure contracts.
