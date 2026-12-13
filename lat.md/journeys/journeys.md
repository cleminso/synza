# Journeys

This view connects actors' goals to billing outcomes. It answers: what happens across the host, Synza, Jazz, and providers, including partial and uncertain outcomes? How does an actor reach an outcome?

## Contents

The topic contracts own end-to-end flows.

- [[publishCatalog|Publish the catalogue]] — Host publication outcomes and internal concurrency checks.
- [[reportUsage|Report usage]] — Per-call consumption, due resets, refusal, and uncertain outcomes.
- [[openCustomerPortal|Open the customer portal]] — Authorized navigation, session uncertainty, and confirmed billing changes.
- [Create or update a Customer](../domain/customer.md#create-or-update-a-customer) — Local profile/default acceptance and optional provider synchronization.
- [Delete a Customer](../domain/customer.md#delete-a-customer) — Provider cleanup, then local operational deletion.
- [[selectPlan|Select a Plan]] — Captured selection, payment, scheduling, activation, and known pending-work continuation.
- [Buy a one-time Plan](../domain/purchase.md#purchase-scenarios) — Direct payment, Checkout, continuation, and grants.
- [React to billing changes](../interfaces/webhook.md) — Webhook processing → accepted subscription changes → host handlers.

## Related views

Use the other views to explain why each step is valid and what it guarantees.

See [[lat.md/domain/domain.md|Domain]] for decision rules, [[lat.md/architecture/architecture.md|Architecture]] for responsibility and consistency boundaries, and [[lat.md/interfaces/interfaces.md|Interfaces]] for input, output, and failure contracts.
