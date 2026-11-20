# Customer implementation

Complete Customer identity, setup, provider synchronization, and removal. The host owns identity mapping and action authorization.

- [ ] [ready] Implement the agreed Customer lifecycle.
  - Next action: implement public-ID and profile validation, then accepted identity uniqueness.
  - Steps:
    - [ ] Implement exact public-ID validation, profile replacement/clearing rules, and concurrent identity acceptance.
    - [ ] Accept Customer, profile, and eligible Free defaults atomically; preserve existing billing work, reject setup during removal, and reconcile uncertain acceptance.
    - [ ] Implement provider association reuse and requested synchronization after local acceptance. Reconcile unknown creation, preserve unrelated provider metadata, and advance checkpoints only after confirmed success.
    - [ ] Implement durable removal intent, verified provider cleanup, and atomic final deletion of owned records. Preserve original-operation evidence through failures and late completions.
    - [ ] Connect upsert/removal and authorized automatic HTTP setup through [Billing API](billingApi.md); use its get/list summaries without duplicating read policy.
    - [ ] Verify concurrent setup/defaults, profile clearing, metadata ownership, lost responses, removal races, partial cleanup, uncertain final deletion, and fresh ID reuse after completion.
  - Complete when: hosts can set up and remove Customers through the public surfaces, with correct Free defaults and provider coordination, without duplicate identities or premature deletion.

Owners: [Customers](../lat.md/domain/customers.md), [Setup journey](../lat.md/journeys/setupCustomer.md), [Removal journey](../lat.md/journeys/removeCustomer.md), [Local acceptance](../lat.md/architecture/storage.md), [Provider synchronization](../lat.md/interfaces/provider.md#customer-synchronization), [Stripe Customer lifecycle](../lat.md/interfaces/stripe.md#customer-lifecycle).

Dependencies: [Catalog](catalog.md) terms, [Subscriptions](subscriptions.md) assignment rules, [Allowances](allowances.md) allocation initialization, [Stripe execution](stripeExecution.md) recovery, and public integration through [Setup](setup.md) and [Billing API](billingApi.md).

Limits: no permanent ID reservation, automatic refunds, physical-erasure guarantee, or public removal-recovery method.

Evidence: [Customer schema](../packages/synza/src/jazz/billing.schema.ts) and [provider association schema](../packages/stripe/src/jazz/stripe.schema.ts) exist; Customer lifecycle execution is absent. Runtime and provider verification have not run.
