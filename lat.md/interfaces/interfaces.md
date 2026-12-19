# Interfaces

This view defines contracts across calling boundaries, including internal HTTP, hosts, and providers. It answers: what must each side supply, receive, and handle?

## Contents

The topic contracts own integration requirements.

- [[stripe|Stripe]] — Catalog publication, Customers, subscription lifecycle, payment routes, portal settings, and ordinary continuation.
- [[webhook|Webhooks and host handlers]] — Webhook processing, billing synchronization, handler registration, and delivery.
- [[webhookDelivery|Webhook delivery]] — Hosted delivery, authenticated replay, delivery results, and local test replay.
- [[billingApi|Calling Synza]] — Shared execution, HTTP, identity, destinations, and errors.
- [[cli|CLI setup]] — Commands, generation, listeners, and storage preparation.
- [[runtime|Runtime configuration and lifecycle]] — Storage selection, configuration, package interfaces, readiness, and shutdown.
- [[simulation|Billing simulation]] — Test Customer clocks, controlled billing time, and progression outcomes.
- [Customers](../domain/customer.md) — Create, update, get, list, delete, and identify Customers.
- [Saved payment methods](../domain/customer.md#list-payment-methods) — Read local Customer observations.
- [Invoices](../domain/invoice.md) — Local summaries of finalized Invoices and [[webhook#invoice.updated|host notification]].

Declaration syntax, offer rules, validation, and identifier inference are in [[catalog|Plans and Features]].

## Related views

Connect each interface to the behavior it exposes and the guarantees it relies on.

See [[lat.md/domain/domain.md|Domain]] for business decisions, [[lat.md/architecture/architecture.md|Architecture]] for authority and execution boundaries, and [[lat.md/journeys/journeys.md|Journeys]] for actors' goals.
