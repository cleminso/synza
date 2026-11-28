# Billing API implementation

Complete the agreed server, HTTP, browser-command, and local-read interfaces. Domain ledgers own billing decisions; this scope owns their public integration.

- [ ] [ready] Implement the agreed Billing API.
  - Next action: implement the remaining HTTP, browser, and portal interfaces.
  - Steps:
    - [ ] Complete HTTP and browser types and error encoding. Configured server methods share Effect operations and thin Promise execution.
    - [ ] Implement command routing, JSON validation, host identification and action authorization, trusted-ID checks, return-destination validation, and HTTP error encoding.
    - [ ] Implement the agreed browser commands and response decoding, credentials, and transport errors without automatic mutation retries.
    - [x] [done] Expose Customer summaries and local financial reads on both configured server surfaces.
      - Outcome: get/list return local Customer, Subscription, and eligible Entitlement summaries. Invoice and saved-method lists return accepted observations without provider calls.
      - Evidence: [Customer reads](../packages/synza/test/customer/query.test.ts), [financial boundary](../packages/synza/test/billing/financialQuery.test.ts), [configured surfaces](../packages/stripe/test/setup/billingReads.test.ts), and [generated-host execution](../packages/cli/test/integration.test.ts).
      - Limits: native Jazz and local provider/capability doubles. Lists scan matching local records before pagination; bounded production query work and live-provider compatibility remain unverified. [Stripe execution](stripeExecution.md#missing-integration) owns observation consistency.
    - [ ] Wire domain commands and provider portal navigation; implement best-effort app-callback dispatch, not durable delivery.
    - [ ] Verify surface parity, authority acceptance, boundary failures, summary exposure, financial-query work, and callback failure behavior.
  - Complete when: the agreed public interfaces are usable over their owning operations, without a second billing implementation or undocumented read endpoints.

Owners: [Billing API](../lat.md/interfaces/billingApi.md), [Billing reads](../lat.md/interfaces/billingReads.md), [App events](../lat.md/interfaces/appEvents.md), [Portal journey](../lat.md/journeys/openCustomerPortal.md), [Lookup constraints](../lat.md/architecture/stripeSchema.md#lookup-and-uniqueness-constraints).

Dependencies: [Setup](setup.md) supplies the instance; domain ledgers supply mutations and access rules; [Stripe execution](stripeExecution.md) supplies accepted financial observations. Catalog's publication interface remains owned by [Catalog](catalog.md).

Public exports: [Effect](../packages/synza/src/effect.ts) and [root](../packages/synza/src/index.ts). [Allowances](allowances.md) owns allowance verification.

- [x] [done] Define internal [identification and HTTP contracts](../packages/synza/src/http/billing.handler.ts).
  - Evidence: one `identify` callback. [Internal composition](../packages/synza/src/setup/synza.binding.ts) shares Effect/Promise operations and delegates the original Request.
  - Limits: HTTP routing, parsing, authorization, and error encoding remain unimplemented. No public exports.
