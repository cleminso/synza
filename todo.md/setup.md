# Setup implementation

Complete host integration for the selected long-running backend, with supplied or Synza-managed Jazz and strict startup.

- [ ] [ready] Implement configuration, generation, and lifecycle integration.
  - Steps:
    - [x] [done] Separate plain configuration, CLI generation, and supplied-Jazz startup under [Setup](../lat.md/interfaces/setup.md#plugin-configuration).
      - Implementation: [generation](../packages/cli/src/generate.ts), [Stripe plugin](../packages/stripe/src/setup/stripe.plugin.ts), and [creation](../packages/synza/src/setup/createSynza.ts).
      - Evidence: [configuration and output protection](../packages/cli/test/generate.test.ts), [schema parity](../packages/cli/test/schema.test.ts), [configured-host integration](../packages/cli/test/integration.test.ts), [creation checks](../packages/stripe/test/setup/creation.test.ts), and [public types](../packages/stripe/typetest/creation.types.ts).
      - Limits: the integration fixture has no prior migrations or data. Existing-store upgrades and migration-history preservation remain unverified. Native memory/SQLite checks and Stripe transport doubles do not verify remote authority or live providers.
    - [ ] Implement native store translation and the complete Synza-managed billing app. Follow the host-managed [generation and migration contract](../lat.md/interfaces/setup.md#host-managed-generation).
    - [ ] Preserve billing permission denials in generated composition and verify direct client read/write isolation.
    - [ ] Implement startup-failure cleanup and cooperative processor disposal; release only owned resources and expose resource cleanup failures.
      - [x] [done] Close admission, stop new claims, wake idle processing, and await the active processor step. Keep admitted calls and callback waits caller-owned.
        - Evidence: [runtime](../packages/synza/test/setup/runtime.test.ts), [surface](../packages/stripe/test/setup/admission.test.ts), [processor](../packages/stripe/test/setup/processor.test.ts), and [assembled checks](../packages/stripe/test/setup/billingLifecycle.test.ts) cover cooperative disposal, queued receipts left unclaimed, caller cancellation, callback completion, crash recovery, and supplied-Jazz ownership.
        - Limits: active worker or callback noncompletion can delay disposal. Processor exit establishes neither caller completion nor native database drainage.
      - [x] [superseded] Coordinated command interruption, callback shutdown, cleanup bounds, and cleanup retry are replaced by [cooperative disposal](../lat.md/interfaces/setup.md#synza-lifecycle).
      - [ ] [ready] Wire owned-resource release through concrete initialization. Processor exit alone does not establish caller or native database drainage.
    - [ ] Verify repeated operations, startup and cleanup failures, processor outages, and preservation of supplied Jazz. Document only verified deployment support.
  - Complete when: the host can await creation and use billing under the selected lifecycle contract, without managing internal queue consumers.

Exclusions: dashboard execution, a plugin-authoring SDK, `push`, and automatic catalog publication. [Billing API](billingApi.md) owns HTTP and browser work.

Owners: [Setup](../lat.md/interfaces/setup.md), [Resource ownership](../lat.md/architecture/storage.md#resource-ownership-and-effect-bridges), [Native data access](../lat.md/architecture/authorization.md#native-data-access), [Deployment](../lat.md/architecture/deployment.md).

Dependencies: [Stripe execution](stripeExecution.md) owns processor mechanics. Reuse [Catalog](catalog.md) wiring rather than create a second publication path. The host owns process supervision.

Limits: duplicate configurations and shared-instance cleanup remain [undecided](../lat.md/architecture/storage.md#database-sharing-and-connections). Platform-adapter methods and generic-server shutdown wiring need completion; Vercel execution remains proposed.

Evidence: [billing permission definitions](../packages/synza/src/jazz/billing.permissions.ts) and supplied-Jazz generation/startup exist. Managed-store and platform lifecycle integration remain unfinished.

- [x] [done] Keep operation binding and processor assembly internal.
  - Evidence: [binding](../packages/synza/src/setup/synza.binding.ts), [runtime](../packages/synza/src/setup/synza.runtime.ts), [Stripe assembly](../packages/stripe/src/setup/stripe.runtime.ts), and [public export checks](../packages/synza/test/setup/publicExports.test.ts). Runtime owns processing, admission, and cooperative processor disposal; supplied Jazz remains host-owned.
  - Verification: [startup checks](../packages/synza/test/setup/runtime.test.ts) and [binding checks](../packages/stripe/test/setup/admission.test.ts) cover startup races, cleanup, Effect/Promise parity, denied operations, and admitted-call continuation. Native Jazz/SQLite checks cover borrowed storage; Stripe HTTP uses doubles.
  - Limits: managed storage initialization and generic host shutdown wiring remain unfinished. Supplied-Jazz public creation and compatibility checks are tracked above.

- [x] [done] Sanitize private worker termination diagnostics.
  - Evidence: [runtime checks](../packages/synza/test/setup/runtime.test.ts) verify post-readiness admission closure, typed failure and defect classification, unknown-code redaction, shutdown defects, and silent clean interruption.
  - Scope: diagnostics contain only reason kinds and allowlisted error codes. No raw errors, messages, stacks, new public configuration, or changed cleanup outcomes.
