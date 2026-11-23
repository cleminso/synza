# Stripe execution implementation

Complete durable webhook processing and recovery for selected Stripe operations. Domain owners decide billing consequences.

- [ ] [ready] Implement the agreed Stripe processing and recovery paths.
  - Next action: define versioned recovery inputs for the selected snapshot events.
  - Steps:
    - [ ] Implement signature-verified ingress and durable, deduplicated recovery envelopes before acknowledgment.
    - [ ] Implement indexed startup/due-work discovery, finite retries, ownership-token claims/reclaims, and atomic local effects/completion.
    - [ ] Implement original-request correlation, selected SDK retry rules, uncertain remote/local outcome reconciliation, and durable blocked diagnostics.
    - [ ] Implement selected notification refreshes and complete financial projections without regressing accepted observations.
    - [ ] Connect subscription recovery and disabled-Customer cleanup to their domain operations; preserve confirmed progress and original identities.
    - [ ] Verify persistent SQLite restart before dispatch, supported-event recovery inputs, discovery boundaries, competing/stale claims, reordered deliveries, interrupted acceptance, and blocked-evidence retention.
  - Complete when: admitted work remains recoverable after restart, selected events produce accepted local effects, and uncertain outcomes do not authorize unsafe repeated remote work. Eventual completion is not promised.

Owners: [Stripe execution](../lat.md/architecture/stripeExecution.md), [Notifications](../lat.md/interfaces/stripeNotifications.md), [Remote acceptance](../lat.md/interfaces/stripe.md#remote-execution-and-local-acceptance), [Stripe schema](../lat.md/architecture/stripeSchema.md), [Transaction acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance).

Dependencies: [Setup](setup.md) owns lifecycle admission; [Subscriptions](subscriptions.md) and [Customers](customers.md) own business operations; [Billing API](billingApi.md) owns financial read interfaces.

Exclusions: [Catalog](catalog.md) owns publication, Product coordination, and Catalog recovery. Reuse common request machinery without duplicating those tasks. Host callbacks remain best-effort.

Evidence: [Stripe schema](../packages/stripe/src/jazz/stripe.schema.ts) declares discovery indexes; ingress and processor execution are absent and unverified.

- [x] [done] Reject invalid calendar instants in retained request evidence before reconciliation accepts another write.
  - Scope: Customer and Catalog read boundaries; preserve optional fields, existing failure codes, and generated storage definitions.
  - Evidence: disposable probes cover both read boundaries and transactional revalidation. Malformed evidence retains the claim with zero checkpoint writes. Optional fields and storage schemas remain unchanged; discovery still precedes initial decoding.
  - Limits: no live Stripe or persistent Jazz recovery verification. Existing malformed records are rejected, not repaired automatically.
  - Owner: [retained request context](../lat.md/architecture/stripeSchema.md#retained-request-context).
