# Setup implementation

Complete host integration for the selected long-running backend, with supplied or Synza-managed Jazz and strict startup.

- [ ] [ready] Implement configuration, generation, and lifecycle integration.
  - Next action: implement storage initialization behind the agreed host interface. Keep initialization callbacks, expected schema metadata, and processor controls internal.
  - Steps:
    - [ ] Implement native store translation, supplied-Jazz readiness, required billing schema and binding compatibility, and native whole-app identity checks before admission.
    - [ ] Implement the complete Synza-managed billing app and host-managed table/permission generation, with whole-app migration guidance.
    - [ ] Preserve billing permission denials in generated composition and verify direct client read/write isolation.
    - [ ] Connect internal startup discovery, processor readiness, and traffic admission to public creation. Scoped assembly and admission closure after processor-loop failure are implemented.
    - [ ] Implement startup-failure cleanup and bounded internal shutdown; release only owned resources and expose cleanup failures.
      - [ ] [ready] Give shutdown ownership of trusted-command callback waits under [App event dispatch](../lat.md/interfaces/appEvents.md#dispatch-and-failures) and [Synza lifecycle](../lat.md/interfaces/setup.md#synza-lifecycle).
        - Evidence: [runtime guards](../packages/synza/src/setup/synza.runtime.ts) admit commands without owning their callback waits. [Promise binding](../packages/synza/src/setup/createSynza.ts) executes commands independently; [dispatch](../packages/stripe/src/subscription/callbacks.service.ts) has no shutdown signal.
        - Next action: add failing shutdown checks for both surfaces, then fix wait ownership separately from structural reductions.
        - Complete when: shutdown stops callback waiting within its bound, observes late rejections, and preserves accepted billing without retrying delivery or cancelling admitted billing work.
        - Limits: a disposable probe uses the actual runtime, binding, and dispatcher with an integration double. The runtime scope closes while the trusted command waits; catch-all dispatch runs after the host releases that wait. This is not a full Stripe flow or retained regression coverage.
    - [ ] Verify repeated operations, startup and cleanup failures, processor outages, and preservation of supplied Jazz. Document only verified deployment support.
  - Complete when: the host can await creation and use billing under the selected lifecycle contract, without managing internal queue consumers.

Owners: [Setup](../lat.md/interfaces/setup.md), [Resource ownership](../lat.md/architecture/storage.md#resource-ownership-and-effect-bridges), [Native data access](../lat.md/architecture/authorization.md#native-data-access), [Deployment](../lat.md/architecture/deployment.md).

Dependencies: [Stripe execution](stripeExecution.md) owns processor mechanics. Reuse [Catalog](catalog.md) wiring rather than create a second publication path. The host owns process supervision.

Limits: duplicate configurations and shared-instance cleanup remain [undecided](../lat.md/architecture/storage.md#database-sharing-and-connections). Platform-adapter methods and generic-server shutdown wiring need completion; Vercel execution remains proposed.

Evidence: [billing permission definitions](../packages/synza/src/jazz/billing.permissions.ts) exist; initialization and generation integration are absent. Full setup runtime verification has not run.

- [x] [done] Keep operation binding and processor assembly internal.
  - Evidence: [binding](../packages/synza/src/setup/createSynza.ts), [runtime](../packages/synza/src/setup/synza.runtime.ts), [Stripe assembly](../packages/stripe/src/setup/stripe.runtime.ts), and [public export checks](../packages/synza/test/setup/publicExports.test.ts). Runtime owns processing, admission, and bounded shutdown; supplied Jazz remains host-owned.
  - Verification: [startup checks](../packages/synza/test/setup/runtime.test.ts) and [binding checks](../packages/stripe/test/setup/admission.test.ts) cover startup races, cleanup, Effect/Promise parity, denied operations, and admitted-call continuation. Native Jazz/SQLite checks cover borrowed storage; Stripe HTTP uses doubles.
  - Validation: `pnpm check` and all 134 focused webhook and setup tests pass.
  - Limits: public creation, storage initialization, compatibility checks, and host shutdown wiring remain unfinished. Bounded worker cleanup does not establish shutdown ownership of trusted-command callback waits; that correction remains open above.

- [x] [done] Sanitize private worker termination diagnostics.
  - Evidence: [runtime checks](../packages/synza/test/setup/runtime.test.ts) verify post-readiness admission closure, typed failure and defect classification, unknown-code redaction, shutdown defects, and silent clean interruption.
  - Scope: diagnostics contain only reason kinds and allowlisted error codes. No raw errors, messages, stacks, new public configuration, or changed cleanup outcomes.
