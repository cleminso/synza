# Architecture

This view assigns responsibilities and explains execution guarantees. It answers: who decides, verifies, accepts, and executes each action, and why?

## Contents

The topic contracts own architecture decisions and their rationale.

- [[cataloguePublication|Catalogue publication]] — Ownership, atomic acceptance, continuation, and host-relative configuration.
- [[customerLifecycle|Customer lifecycle]] — Atomic Save, creation protection, and verified Delete.
- [[allowance|Allowance accounting]] — Atomic consumption/reset, lifecycle predicates, and uncertain outcomes.
- [[webhookProcessing|Webhook processing]] — Awaited handling, atomic business effects, concurrency, and redelivery.
- [[boundaries|Boundaries]] — Host, Synza, Jazz, and provider responsibilities and composition.
- [[authorization|Authorization]] — Action authorization, HTTP controls, and server-only billing data.
- [[storage|Storage]] — Authority acceptance, connection ownership, exact quantities, and backup safety.
- [[deployment|Deployment]] — Execution placement, request lifetime, and supported targets.

## Related views

Use architecture to explain how the other views' contracts can be enforced.

See [[lat.md/domain/domain.md|Domain]] for valid decisions and atomic changes, [[lat.md/journeys/journeys.md|Journeys]] for responsibility crossings, and [[lat.md/interfaces/interfaces.md|Interfaces]] for caller-facing guarantees.

[[data-model|Data model]] connects billing concepts, current record declarations, and rule owners.
