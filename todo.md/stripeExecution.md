# Stripe execution implementation

Complete durable webhook processing and recovery for selected Stripe operations. Domain owners decide billing consequences.

- [ ] [ready] Implement the agreed Stripe processing and recovery paths.
  - Next action: implement claim/reclaim transitions over stored work.
  - Steps:
    - [x] Implement versioned input and internal deduplicated receipt for the current-lifecycle `customer.subscription.updated` subset; consume stored input under an existing claim.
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

Implemented: internal [receipt](../packages/stripe/src/webhook/receiveWebhookEvent.ts) and [consumer](../packages/stripe/src/webhook/consumeSubscriptionUpdate.ts) for current-lifecycle `customer.subscription.updated`, using stored input and an existing claim.

Retained [receipt checks](../packages/stripe/test/webhook/receiveWebhookEvent.test.ts) cover duplicate-state preservation and conflicting input. [Claim checks](../packages/stripe/test/webhook/consumeSubscriptionUpdate.test.ts) reject replaced tokens before provider calls, callbacks, or billing changes. Both use native Jazz memory and generated tables; transport and callbacks are doubles. Claim transitions are seeded; successful reconciliation and processor recovery are not exercised.

Disposable native Jazz probes cover deduplication, input/claim checks, concurrent completion, rollback, and reentry. Generated app handles compile against both operations. Provider HTTP and malformed-input reads use doubles. SQLite close/reopen preserves input; it does not prove processor startup recovery or existing-store migration.

Remaining: signature-verified HTTP ingress, claim/reclaim, discovery, and processor lifecycle. Full historical event recovery and live Stripe behavior remain unverified.

- [x] [done] Define internal [ingress](../packages/stripe/src/webhook/webhook.ingress.ts) and [processor](../packages/stripe/src/setup/stripe.processor.ts) integration contracts.
  - Scope: verify before durable receipt; expose processor startup and fatal failure to setup. Reuse receipt, consumer, and transaction acceptance.
  - Limits: contracts only. No ingress verifier or processor runtime.

- [x] [done] Reject invalid calendar instants in retained request evidence before reconciliation accepts another write.
  - Scope: Customer and Catalog read boundaries; preserve optional fields, existing failure codes, and generated storage definitions.
  - Evidence: disposable probes cover both read boundaries and transactional revalidation. Malformed evidence retains the claim with zero checkpoint writes. Optional fields and storage schemas remain unchanged; discovery still precedes initial decoding.
  - Limits: no live Stripe or persistent Jazz recovery verification. Existing malformed records are rejected, not repaired automatically.
  - Owner: [retained request context](../lat.md/architecture/stripeSchema.md#retained-request-context).
