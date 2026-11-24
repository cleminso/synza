# Setup implementation

Complete host integration for the selected long-running backend, with supplied or Synza-managed Jazz and strict startup.

- [ ] [ready] Implement configuration, generation, and lifecycle integration.
  - Next action: implement storage initialization and compatibility checks. Public creation requires strict startup.
  - Steps:
    - [ ] Implement native store translation, supplied-Jazz schema compatibility checks, and readiness integration.
    - [ ] Implement the complete Synza-managed billing app and host-managed table/permission generation, with whole-app migration guidance.
    - [ ] Preserve billing permission denials in generated composition and verify direct client read/write isolation.
    - [ ] Integrate startup discovery, processor readiness, traffic admission, and admission failure after processor-loop failure.
    - [ ] Implement startup-failure cleanup and bounded internal shutdown; release only owned resources and expose cleanup failures.
    - [ ] Verify repeated operations, startup and cleanup failures, processor outages, and preservation of supplied Jazz. Document only verified deployment support.
  - Complete when: the host can await creation and use billing under the selected lifecycle contract, without managing internal queue consumers.

Owners: [Setup](../lat.md/interfaces/setup.md), [Resource ownership](../lat.md/architecture/storage.md#resource-ownership-and-effect-bridges), [Native data access](../lat.md/architecture/authorization.md#native-data-access), [Deployment](../lat.md/architecture/deployment.md).

Dependencies: [Stripe execution](stripeExecution.md) owns processor mechanics. Reuse [Catalog](catalog.md) wiring rather than create a second publication path. The host owns process supervision.

Limits: duplicate configurations and shared-instance cleanup remain [undecided](../lat.md/architecture/storage.md#database-sharing-and-connections). Platform-adapter methods and generic-server shutdown wiring need completion; Vercel execution remains proposed.

Evidence: [billing permission definitions](../packages/synza/src/jazz/billing.permissions.ts) exist; initialization and generation integration are absent. Full setup runtime verification has not run.

- [x] [done] Define internal setup contracts and bind existing operations.
  - Evidence: [core binding](../packages/synza/src/setup/createSynza.ts) and [Stripe binding](../packages/stripe/src/setup/stripe.binding.ts). No resource acquisition or billing work runs during binding.
  - Verification: checks and disposable type probes pass. Native Jazz probes cover binding, surface parity, Clock, configuration capture, replay, delegation, failures, and ownership. HTTP is a double; a rejecting transport confirms zero provider calls.
  - Limits: public creation, initialization, processor startup, admission, and cleanup remain unimplemented. Public configuration syntax remains unfinished.
