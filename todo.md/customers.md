# Customer implementation

Complete Customer identity, setup, provider synchronization, and removal. The host owns identity mapping and action authorization.

The [approved stored-state audit](subscriptions.md#transition-implementation) owns permanent Stripe destination scope, timestamp removal, default-projection removal, and cleanup through core purchase ownership. Existing lifecycle and DELETE barriers remain. See that item for evidence and validation limits.

- [x] [done] Simplify Customer action phases while preserving convergence and creation binding.
  - Contracts: [Customer synchronization](../lat.md/interfaces/provider.md#customer-synchronization), [Stripe lifecycle](../lat.md/interfaces/stripe.md#customer-lifecycle), and [Customer fields](../lat.md/architecture/stripeSchema.md#customer-association).
  - Creation outcome: verified identity binds independently of old profile values under [Stripe lifecycle](../lat.md/interfaces/stripe.md#customer-lifecycle). Removal recovery binds only.
  - Synchronization outcome: explicit calls converge to the current accepted profile, including after stopped unknown UPDATEs. Metadata ownership survives uncertainty under [Stripe lifecycle](../lat.md/interfaces/stripe.md#customer-lifecycle).
  - Representation outcome: action-specific phases replace pending outcomes, duplicate targets, and frozen profile payloads under [Customer fields](../lat.md/architecture/stripeSchema.md#customer-association). Cleanup targets and DELETE admission remain.
  - Removal outcome: retained release progress prevents repeated cleanup and obsolete commercial checks under [Removal coordination](../lat.md/architecture/stripeExecution.md#customer-removal-coordination).
  - Evidence: [profile convergence](../packages/stripe/test/customer/profileConvergence.test.ts), [Customer synchronization](../packages/stripe/test/customer/portal.test.ts), and [paid removal](../packages/stripe/test/customer/paidRemoval.test.ts).
  - Limits: native Jazz and Stripe doubles establish local behavior only. No automatic takeover or new public recovery API. Incompatible-upgrade recovery, live-provider, abrupt-crash, and existing-store migration guarantees remain unverified or excluded.

- [x] [done] Simplify disabled-Customer cleanup around durable Customer DELETE admission.
  - Superseded: completed release-input retention is replaced by the [phase simplification above](#customer-implementation); scoped ownership checks remain.
  - Contracts: [Removal coordination](../lat.md/architecture/stripeExecution.md#customer-removal-coordination), [Stripe removal](../lat.md/interfaces/stripe.md#customer-removal), and [local acceptance](../lat.md/architecture/storage.md#customer-removal-acceptance).
  - Outcome: disablement precedes cleanup; known open Checkouts and active/not-started schedules close with no final invoice or proration. Unknown creators and unsafe senders block admission.
  - Outcome: retained cleanup targets and owner links replace cleanup JSON, discovery flags, and Subscription-ID discovery. Complete current-attempt discovery and pagination precede durable DELETE admission. Cleanup ownership readers exclude commercial-term checks on every path; purchase verification retains them.
  - Outcome: Checkout expiry and schedule cancellation use [cleanup checkpoints](../lat.md/architecture/stripeSchema.md#customer-association) rather than retained retry context.
  - Superseded: the [convergence item above](#customer-implementation) replaces confirmed-failure-only UPDATE retirement; unknown creation and active senders remain blocked.
  - Recovery: after admission, verify or resend the original idempotent DELETE without rediscovery or commercial-history reconstruction. Final local deletion requires verified scoped Customer deletion and unchanged native Customer identity and `removalId`.
  - Evidence: [DELETE admission](../packages/stripe/test/customer/removalAdmission.test.ts), [paid removal](../packages/stripe/test/customer/paidRemoval.test.ts), and [sender ownership](../packages/stripe/test/subscription/senderOwnership.test.ts) cover local state, cleanup progress, and forbidden effects with Stripe transport doubles. No universal post-DELETE Subscription GET remains.
  - Limits: local evidence only; prior inventory evidence below describes the replaced model. Live Stripe, crash-loss, remote authority, separate-process sender recovery, and existing-store migration remain unverified or outside scope.
  - Related work: [Stripe execution](stripeExecution.md#remote-mutation-recovery) owns native verified correlation and sender-safe JSON deletion. Cleanup does not infer sender stop from absent JSON without enforced retention invariants.

- [ ] [ready] Implement the agreed Customer lifecycle.
  - Next action: verify the Customer adapter in an approved Stripe sandbox and verify overlapping clients against a shared authority.
  - Ownership review: complete when the [open question](../lat.md/interfaces/stripe.md#customer-removal) has an approved decision supported by resource-discovery and deletion evidence.
  - Steps:
    - [x] [done] Implement exact public-ID validation, profile replacement and clearing, and serializable identity acceptance.
    - [x] [done] Accept Customer, profile, and eligible Free defaults atomically. Preserve existing billing work, reject setup during removal, and reconcile uncertain local acceptance.
      - Evidence: [default occupancy checks](../packages/synza/test/customer/upsertCustomer.test.ts) preserve current Plans before future cutoffs, including defaults moved to another Group. Invalid lifecycle evidence rejects setup without profile changes.
    - [x] [done] Dispatch the [App event](../lat.md/interfaces/appEvents.md#registration-and-payload) with readonly subscription summaries for newly accepted lifecycle changes, including Free defaults.
      - Outcome: [callback dispatch](../packages/synza/src/subscription/callbacks.service.ts) reuses [SubscriptionSummary](../packages/synza/src/customer/customer.query.ts) through a separate read-only query. Both configured surfaces use the shared [setup pipeline](../packages/synza/src/customer/upsertCustomer.command.ts). The [App event contract](../lat.md/interfaces/appEvents.md#dispatch-and-failures) owns dispatch rules.
      - Evidence: [Customer](../packages/synza/test/customer/upsertCustomer.test.ts), [assembled lifecycle](../packages/stripe/test/setup/billingLifecycle.test.ts), [callback](../packages/stripe/test/subscription/callbacks.test.ts), and [HTTP setup](../packages/synza/test/http/setupCustomer.test.ts) tests exercise payloads, acceptance boundaries, and failure handling.
      - Validation gap: callback-completion and startup-recovery acceptance remain unverified.
      - Exclusions: accounting changes are out of scope.
      - Limits: checks use native Jazz and Stripe transport doubles, with injected acceptance faults. Live Stripe, transport loss, separate-process acceptance, and crash delivery remain unverified.
    - [x] [done] Synchronize after local acceptance. Reuse associations, retain unknown creation evidence, preserve unrelated Stripe metadata, and checkpoint only confirmed results.
      - Superseding work: completed current-profile convergence above owns the replacement of profile checkpoints and frozen-profile recovery, with its local evidence and limits.
    - [x] [done] Accept durable removal intent, retain the Stripe cleanup inventory and step evidence, and require verified cleanup before atomic local deletion.
      - Superseding work: the cleanup item above replaces the inventory and discovery model and owns its local evidence. This historical completion describes the former model.
    - [x] [done] Connect retained purchase recovery and late Checkout/upgrade notifications to removal through [Stripe execution](stripeExecution.md#remote-mutation-recovery) and [Subscriptions](subscriptions.md). Unresolved work blocks removal until it can be reconciled.
    - [x] [done] Connect upsert/removal and authorized automatic HTTP setup through [Billing API](billingApi.md); use its get/list summaries without duplicating read policy.
      - Outcome: configured instances in both storage modes bind Customer commands and summaries. Authorized HTTP commands use the shared automatic setup operation.
      - Evidence: [operation binding](../packages/synza/src/setup/synza.binding.ts), [transaction-local HTTP setup](../packages/synza/test/http/setupCustomer.test.ts), and [assembled commands](../packages/stripe/test/setup/http.test.ts).
    - [ ] Verify concurrent setup/defaults, profile clearing, metadata ownership, lost responses, removal races, partial cleanup, uncertain final deletion, and fresh ID reuse after completion.
  - Complete when: hosts can set up and remove Customers through the public surfaces, with correct Free defaults and provider coordination, without duplicate identities or premature deletion.

Owners: [Customers](../lat.md/domain/customers.md), [Setup journey](../lat.md/journeys/setupCustomer.md), [Removal journey](../lat.md/journeys/removeCustomer.md), [Local acceptance](../lat.md/architecture/storage.md), [Provider synchronization](../lat.md/interfaces/provider.md#customer-synchronization), [Stripe Customer lifecycle](../lat.md/interfaces/stripe.md#customer-lifecycle).

Dependencies: [Catalog](catalog.md) terms, [Subscriptions](subscriptions.md) assignment rules, [Allowances](allowances.md) allocation initialization, [Stripe execution](stripeExecution.md) recovery, and public integration through [Setup](setup.md) and [Billing API](billingApi.md).

Limits: no permanent ID reservation, automatic refunds, physical-erasure guarantee, or public removal-recovery method.

Evidence: [Synza Customer upsert](../packages/synza/src/customer/upsertCustomer.command.ts), [Synza Customer removal](../packages/synza/src/customer/deleteCustomer.command.ts), and the [Stripe adapter](../packages/stripe/src/customer/customer.binding.ts) run over a supplied Jazz authority. Internal [operation binding](../packages/synza/src/setup/synza.binding.ts) connects guarded Promise and Effect calls. Public initialization remains under [Setup](setup.md).

- Type evidence: disposable probes accept native Jazz-generated handles and reject invalid command payloads and missing Customer adapters.
- Local runtime: disposable Jazz memory probes covered concurrent setup, Free defaults, allocation preservation, profile clearing, uncertain authority verdicts, and ID reuse.
- Provider double: the installed Stripe SDK against local HTTP covered metadata ownership, lost creation and deletion responses, failed checkpoint persistence, removal during synchronization, incomplete discovery, late Checkout completion, and the exact retry cutoff. A SQLite reopen preserved cleanup evidence.
- Correction probes: the installed Effect runtime and Stripe SDK with stateful Jazz and transport doubles verify zero-write rejection without Customer adapters, provider occupancy without profile synchronization, retained verified synchronization results, frozen-profile recovery, cooperative interruption, failed evidence persistence, and default allocation preservation. These probes do not establish Jazz durability.
- Schema probes cover exact IDs, profile omission/clearing, metadata copies, and getter failures. Timestamps use Effect Clock; the SDK wall-clock guard remains separate. [Core boundary probes](allowances.md) cover native memory and SQLite execution.
- Unverified: real Stripe behavior, separate-process acceptance, and recovery of an unfinished sender after a crash. Missing evidence blocks deletion; it does not prove noncreation.
