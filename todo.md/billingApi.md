# Billing API implementation

Complete the agreed server, HTTP, browser-command, and local-read interfaces. Domain ledgers own billing decisions; this scope owns their public integration.

- [ ] [ready] Implement the agreed Billing API.
  - Next action: implement Customer summaries and the remaining HTTP, browser, and portal interfaces.
  - Steps:
    - [ ] Implement shared types and errors, native Effect composition, and thin Promise execution over the same operations.
    - [ ] Implement command routing, JSON validation, host identification and action authorization, trusted-ID checks, return-destination validation, and HTTP error encoding.
    - [ ] Implement the agreed browser commands and response decoding, credentials, and transport errors without automatic mutation retries.
    - [ ] Implement Customer summaries and local financial reads with required filters, pagination, ordering, nullable observations, and exact quantities.
    - [ ] Wire domain commands and provider portal navigation; implement best-effort app-callback dispatch, not durable delivery.
    - [ ] Verify surface parity, authority acceptance, boundary failures, summary exposure, financial-query work, and callback failure behavior.
  - Complete when: the agreed public interfaces are usable over their owning operations, without a second billing implementation or undocumented read endpoints.

Owners: [Billing API](../lat.md/interfaces/billingApi.md), [Billing reads](../lat.md/interfaces/billingReads.md), [App events](../lat.md/interfaces/appEvents.md), [Portal journey](../lat.md/journeys/openCustomerPortal.md), [Lookup constraints](../lat.md/architecture/stripeSchema.md#lookup-and-uniqueness-constraints).

Dependencies: [Setup](setup.md) supplies the instance; domain ledgers supply mutations and access rules; [Stripe execution](stripeExecution.md) supplies accepted financial observations. Catalog's publication interface remains owned by [Catalog](catalog.md).

Evidence: [Effect](../packages/synza/src/effect.ts) and the [root](../packages/synza/src/index.ts) expose supplied-Jazz creation and existing guarded commands. [Setup](setup.md) owns this wiring and its limits. Customer summaries, full HTTP routing, portal execution, and browser integration remain unfinished. Allowance verification is owned by [Allowances](allowances.md).

- [x] [done] Define internal [identification and HTTP contracts](../packages/synza/src/http/billing.handler.ts).
  - Evidence: one `identify` callback. [Internal composition](../packages/synza/src/setup/synza.binding.ts) shares Effect/Promise operations and delegates the original Request.
  - Limits: HTTP routing, parsing, authorization, and error encoding remain unimplemented. No public exports.
