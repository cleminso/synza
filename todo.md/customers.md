# Customer implementation

Complete Customer identity, setup, provider synchronization, and removal. The host owns identity mapping and action authorization.

- [ ] [ready] Implement the agreed Customer lifecycle.
  - Next action: verify the Customer adapter in an approved Stripe sandbox and verify overlapping clients against a shared authority.
  - Steps:
    - [x] [done] Implement exact public-ID validation, profile replacement and clearing, and serializable identity acceptance.
    - [x] [done] Accept Customer, profile, and eligible Free defaults atomically. Preserve existing billing work, reject setup during removal, and reconcile uncertain local acceptance.
    - [ ] [ready] Dispatch the [App event](../lat.md/interfaces/appEvents.md#trigger-scope) for newly accepted Free defaults.
      - Evidence: [Customer setup](../packages/synza/src/customer/upsertCustomer.command.ts) accepts default assignments, but neither it nor [operation binding](../packages/synza/src/setup/createSynza.ts) dispatches their callback. Atomic acceptance above does not establish notification.
      - Next action: add failing checks for first setup, repeated setup, profile-only changes, and multiple defaults. Keep the fix separate from structural reductions.
      - Complete when: newly accepted defaults attempt `customer.updated` after confirmed acceptance, without notifications for unchanged setup or profile-only edits. Verify callback failure isolation and the path where later provider synchronization fails.
      - Limits: source evidence only; no runtime proof or retained regression coverage for this gap.
    - [x] [done] Synchronize after local acceptance. Reuse associations, retain unknown creation evidence, preserve unrelated Stripe metadata, and checkpoint only confirmed results.
    - [x] [done] Accept durable removal intent, retain the Stripe cleanup inventory and step evidence, and require verified cleanup before atomic local deletion.
    - [ ] Connect late purchase and notification recovery through [Stripe execution](stripeExecution.md) and [Subscriptions](subscriptions.md). Unresolved work blocks removal until it can be reconciled.
    - [ ] Connect upsert/removal and authorized automatic HTTP setup through [Billing API](billingApi.md); use its get/list summaries without duplicating read policy.
    - [ ] Verify concurrent setup/defaults, profile clearing, metadata ownership, lost responses, removal races, partial cleanup, uncertain final deletion, and fresh ID reuse after completion.
  - Complete when: hosts can set up and remove Customers through the public surfaces, with correct Free defaults and provider coordination, without duplicate identities or premature deletion.

Owners: [Customers](../lat.md/domain/customers.md), [Setup journey](../lat.md/journeys/setupCustomer.md), [Removal journey](../lat.md/journeys/removeCustomer.md), [Local acceptance](../lat.md/architecture/storage.md), [Provider synchronization](../lat.md/interfaces/provider.md#customer-synchronization), [Stripe Customer lifecycle](../lat.md/interfaces/stripe.md#customer-lifecycle).

Dependencies: [Catalog](catalog.md) terms, [Subscriptions](subscriptions.md) assignment rules, [Allowances](allowances.md) allocation initialization, [Stripe execution](stripeExecution.md) recovery, and public integration through [Setup](setup.md) and [Billing API](billingApi.md).

Limits: no permanent ID reservation, automatic refunds, physical-erasure guarantee, or public removal-recovery method.

Evidence: [Synza Customer upsert](../packages/synza/src/customer/upsertCustomer.command.ts), [Synza Customer removal](../packages/synza/src/customer/deleteCustomer.command.ts), and the [Stripe adapter](../packages/stripe/src/customer/customer.binding.ts) run over a supplied Jazz authority. They are not wired to `createSynza`.

- Type evidence: disposable probes accept native Jazz-generated handles and reject invalid command payloads and missing Customer adapters.
- Local runtime: disposable Jazz memory probes covered concurrent setup, Free defaults, allocation preservation, profile clearing, uncertain authority verdicts, and ID reuse.
- Provider double: the installed Stripe SDK against local HTTP covered metadata ownership, lost creation and deletion responses, failed checkpoint persistence, removal during synchronization, incomplete discovery, late Checkout completion, and the exact retry cutoff. A SQLite reopen preserved cleanup evidence.
- Correction probes: the installed Effect runtime and Stripe SDK with stateful Jazz and transport doubles verify zero-write rejection without Customer adapters, provider occupancy without profile synchronization, retained verified synchronization results, frozen-profile recovery, cooperative interruption, failed evidence persistence, and default allocation preservation. These probes do not establish Jazz durability.
- Schema probes cover exact IDs, profile omission/clearing, metadata copies, and getter failures. Timestamps use Effect Clock; the SDK wall-clock guard remains separate. [Core boundary probes](allowances.md) cover native memory and SQLite execution.
- Unverified: real Stripe behavior, separate-process acceptance, and recovery of an unfinished sender after a crash. Missing evidence blocks deletion; it does not prove noncreation.
