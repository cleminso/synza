# Interfaces

This view defines contracts between Synza, hosts, and provider integrations. It answers: what must each side supply, receive, and handle? How do hosts and providers interact with Synza?

## Contents

The topic contracts own integration requirements. This index owns guidance for writing them.

- [[setup|Setup and lifecycle]] — Storage/platform configuration, generation, strict startup, shutdown, and official guide direction.
- [[billingApi|Billing API]] — Commands, queries, results, errors, and request identity.
- [[billingReads|Billing reads]] — Customer summaries, financial observations, pagination, and freshness.
- [[client|Client]] — Links to browser-command and data-access contracts.
- [[appEvents|App events]] — Optional lifecycle callbacks, payloads, and delivery limits.
- [[declarations|Declarations]] — Feature and Plan declaration API and validation behavior.
- [[provider|Provider]] — Shared verification, association, and failure obligations.
- [[stripe|Stripe]] — Stripe behavior, integration questions, and acceptance examples.
- [[stripeNotifications|Stripe notifications]] — Selected events, observation refresh, and development delivery retry.

## Rules

Document the caller's obligations and observable results, not the internal implementation.

- State required inputs, identity evidence, authorization obligations, and configuration.
- Describe outputs, business refusals, operational failures, and uncertain outcomes separately.
- Define replay, idempotency, and cancellation guarantees only where agreed.
- Label proposed signatures and examples; they do not establish implemented exports.
- Keep transport, execution style, and resource requirements explicit when they affect callers.
- Link domain rules and architecture guarantees instead of redefining them.

## Related views

Connect each interface to the behavior it exposes and the guarantees it relies on.

See [[lat.md/domain/domain.md|Domain]] for business decisions, [[lat.md/architecture/architecture.md|Architecture]] for authority and execution boundaries, and [[lat.md/journeys/journeys.md|Journeys]] for actors' goals.
