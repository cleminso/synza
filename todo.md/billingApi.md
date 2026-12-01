# Billing API implementation

Complete the agreed server, HTTP, browser-command, and local-read interfaces. Domain ledgers own billing decisions; this scope owns their public integration.

- [x] [done] Apply invocation destination approval and terminal replay rules across public subscription surfaces.
  - Contract: [Return destinations](../lat.md/interfaces/billingApi.md#return-destinations).
  - Outcome: invocation destinations are resolved and authorized before effects; terminal replay skips setup and navigation-policy gates. First Checkout creation has authorized caller context. Shared HTTP, Promise, and Effect operations preserve public inputs.
  - Evidence: [HTTP setup](../packages/synza/test/http/setupCustomer.test.ts), [destination approval](../packages/synza/test/billing/returnDestination.test.ts), and [Checkout creation](../packages/stripe/test/checkout/creation.test.ts) cover local boundaries. [Subscriptions](subscriptions.md) owns purchase identity; [Stripe execution](stripeExecution.md#remote-mutation-recovery) owns frozen request recovery.
  - Limits: local evidence only. Prior captured-destination evidence below describes the former model. Live-provider, deployed cookie/CORS, remote-authority, crash-loss, and existing-store migration guarantees remain unverified or outside scope.

- [ ] [ready] Implement the agreed Billing API.
  - Next action: verify the implemented boundaries in approved deployment and provider environments.
  - Steps:
    - [x] [done] Complete HTTP and browser types and error encoding. Configured server methods share Effect operations and thin Promise execution.
    - [x] [done] Implement command routing, JSON validation, host identification and action authorization, trusted-ID checks, return-destination validation, and HTTP error encoding.
    - [x] [done] Implement browser commands and response decoding, credentials, and transport errors without automatic mutation retries.
      - Evidence: [HTTP boundary](../packages/synza/test/http/handler.test.ts), [transaction-local setup](../packages/synza/test/http/setupCustomer.test.ts), [browser client](../packages/synza/test/client/client.test.ts), and [assembled commands](../packages/stripe/test/setup/http.test.ts).
      - Prior outcome: one request admission covers identification, setup, and execution. Terminal replay skips setup. Original request keys and captured destinations remained authoritative. The destination item above supersedes purchase destination capture. Webhook verification receives the original unread Request.
      - Limits: local execution uses native Jazz memory and provider capabilities or transport doubles. Live-provider behavior, deployed cookie/CORS policy, and remote authority remain unverified.
    - [x] [done] Expose Customer summaries and local financial reads on both configured server surfaces.
      - Outcome: get/list return local Customer, Subscription, and eligible Entitlement summaries. Invoice and saved-method lists return accepted observations without provider calls.
      - Evidence: [Customer reads](../packages/synza/test/customer/query.test.ts), [financial boundary](../packages/synza/test/billing/financialQuery.test.ts), [configured surfaces](../packages/stripe/test/setup/billingReads.test.ts), and [generated-host execution](../packages/cli/test/integration.test.ts).
      - Limits: native Jazz and local provider/capability doubles. Lists scan matching local records before pagination; bounded production query work and live-provider compatibility remain unverified. [Stripe execution](stripeExecution.md#runtime-integration) owns observation consistency.
      - Invoice lists exclude payment allocations. [Stripe execution](stripeExecution.md#remote-mutation-recovery) owns remaining redesign acceptance.
    - [x] [done] Expose trusted server portal navigation on both configured surfaces.
      - Outcome: existing active Customers can open merchant-default sessions after destination approval and provider-association recovery. [Portal journey](../lat.md/journeys/openCustomerPortal.md) owns independent-session and removal-admission rules.
      - Evidence: [shared operation](../packages/synza/src/customer/customerPortal.command.ts), [Stripe execution](../packages/stripe/src/customer/customerPortal.command.ts), [configured portal checks](../packages/stripe/test/customer/portal.test.ts), and [public types](../packages/stripe/typetest/portal.types.ts).
      - Limits: native Jazz memory and Stripe transport doubles. Live portal behavior and remote authority remain unverified.
      - Exclusions: HTTP/browser commands, persistent portal sessions, settings provisioning, and remote revocation.
    - [x] [done] Connect HTTP commands to shared domain operations and existing best-effort callbacks.
    - [ ] Verify surface parity, authority acceptance, boundary failures, summary exposure, financial-query work, and callback failure behavior.
  - Complete when: the agreed public interfaces are usable over their owning operations, without a second billing implementation or undocumented read endpoints.

Owners: [Billing API](../lat.md/interfaces/billingApi.md), [Billing reads](../lat.md/interfaces/billingReads.md), [App events](../lat.md/interfaces/appEvents.md), [Portal journey](../lat.md/journeys/openCustomerPortal.md), [Lookup constraints](../lat.md/architecture/stripeSchema.md#lookup-and-uniqueness-constraints).

Dependencies: [Setup](setup.md) supplies the instance; domain ledgers supply mutations and access rules; [Stripe execution](stripeExecution.md) supplies accepted financial observations. Catalog's publication interface remains owned by [Catalog](catalog.md).

Public exports: [Effect](../packages/synza/src/effect.ts) and [root](../packages/synza/src/index.ts). [Allowances](allowances.md) owns allowance verification.

- [x] [done] Define internal [identification and HTTP contracts](../packages/synza/src/http/billing.handler.ts).
  - Evidence: one `identify` callback. [Internal composition](../packages/synza/src/setup/synza.binding.ts) shares Effect/Promise operations and delegates the original Request.
  - Outcome: `identify` is configured on instances in both storage modes; public types are exported on both server surfaces. HTTP routing, parsing, authorization, and error encoding use the shared core boundary.
