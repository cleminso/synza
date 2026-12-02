# Setup implementation

Complete host integration for the selected long-running backend, with supplied or Synza-managed Jazz and strict startup.

- [ ] [deferred] Review the upgrade procedure for pending request recipes, API semantics, and schemas.
  - Trigger: an incompatible upgrade is proposed.
  - Owner: [Jazz lifecycle](../lat.md/interfaces/setup.md#jazz-lifecycle).
  - Complete when: an approved procedure defines how to stop old senders, handle pending work, and verify compatibility and rollback limits.
  - Scope: decision and supporting upgrade evidence; implementation is excluded.

- [ ] [ready] Implement configuration, generation, and lifecycle integration.
  - Steps:
    - [x] [done] Share declarations between the host-written server instance and CLI generation under [Setup](../lat.md/interfaces/setup.md#plugin-configuration).
      - Implementation: [generation](../packages/cli/src/generate.ts), [Stripe plugin](../packages/stripe/src/setup/stripe.plugin.ts), and [creation](../packages/synza/src/setup/createSynza.ts).
      - Evidence: [configuration and output protection](../packages/cli/test/generate.test.ts), [schema parity](../packages/cli/test/schema.test.ts), [configured-host integration](../packages/cli/test/integration.test.ts), [creation checks](../packages/stripe/test/setup/creation.test.ts), and [public types](../packages/stripe/typetest/creation.types.ts).
      - Outcome: `billing.ts` exports the server instance. Runtime and CLI share `billingOptions`; the CLI defaults to `billingOptions.ts` and does not generate server code. Routes and trusted server code reuse the instance without changing its lifecycle.
      - Limits: the host-composition fixture has no prior migrations or data. Managed upgrade and remote-core limits are recorded below.
    - [x] [done] Implement native SQLite, memory, and remote translation with the package-generated complete Core and Stripe app, permissions, and migration baseline.
      - Implementation: [storage acquisition](../packages/synza/src/setup/synza.storage.ts), [creation](../packages/synza/src/setup/createSynza.ts), and the [Stripe plugin](../packages/stripe/src/setup/stripe.plugin.ts) with its [generated app](../packages/stripe/src/jazz/managed-app/).
      - Outcome: managed creation accepts no host app and runs no runtime compiler. Exactly one provider is required. Unsupported extra table contributions fail compatibility before storage opens. Known duplicate Synza targets and supplied Jazz identities fail with `CONFLICT`.
      - Contract: [managed configuration](../lat.md/interfaces/setup.md#storage-and-platform-configuration) and [target isolation](../lat.md/architecture/storage.md#database-sharing-and-connections). Host-managed ownership is unchanged.
      - Evidence: [creation scenarios](../packages/stripe/test/setup/creation.test.ts) and [public type contracts](../packages/stripe/typetest/creation.types.ts).
      - Validation: [local remote-core checks](../packages/stripe/test/setup/managedRemote.test.ts) cover both authentication inputs, reconnect, ownership, and retained data. Limits are recorded below.
    - [x] [done] Verify managed startup and host-managed composition.
      - Outcome: managed creation needs no host-generated Jazz files or host Jazz imports. Host-managed creation composes billing into one complete app under [Storage modes](../lat.md/architecture/storage.md#storage-modes).
      - Evidence: [managed server-module and route integration](../packages/stripe/test/setup/creation.test.ts), native permission rejection in the same suite, and [host composition and route integration](../packages/cli/test/integration.test.ts).
      - Limits: native permission validation can create storage files before rejecting invalid permissions. [Native project validation](../lat.md/interfaces/setup.md#host-managed-generation) remains unchanged; independently generated apps in one host project are not a required setup path.
    - [ ] Preserve billing permission denials in generated composition and verify direct client read/write isolation.
    - [x] [done] Implement startup-failure cleanup and cooperative processor disposal; release only owned resources and expose resource cleanup failures.
      - [x] [done] Close admission, stop new claims, wake idle processing, and await active processor work and admitted billing executions with their cleanup. Preserve caller-owned fibers, services, and cancellation.
        - Evidence: [runtime](../packages/synza/test/setup/runtime.test.ts), [surface](../packages/stripe/test/setup/admission.test.ts), [processor](../packages/stripe/test/setup/processor.test.ts), and [assembled checks](../packages/stripe/test/setup/billingLifecycle.test.ts) cover cooperative disposal, queued receipts left unclaimed, caller cancellation, callback completion, crash recovery, and supplied-Jazz ownership.
        - Limits: active worker, admitted call, or callback noncompletion can delay cleanup. An interrupted Effect can leave a noncancelable external SDK Promise running; remote cancellation and rollback are not guaranteed.
      - [x] [superseded] Coordinated command interruption, callback shutdown, cleanup bounds, and cleanup retry are replaced by [cooperative disposal](../lat.md/interfaces/setup.md#synza-lifecycle).
      - [x] [done] Wire owned-resource release through concrete initialization.
        - Evidence: [native acquisition and release](../packages/synza/src/setup/synza.storage.ts), [startup assembly](../packages/synza/src/setup/createSynza.ts), and [creation scenarios](../packages/stripe/test/setup/creation.test.ts).
        - Outcome: storage closes after processor and admitted-call cleanup, including [pending provider continuation](../packages/stripe/test/setup/creation.test.ts). Close failure emits a safe diagnostic, fails Effect scope cleanup, and retains the target claim. Both surfaces preserve startup failures; interrupted startup leaves the caller scope open. Supplied Jazz stays open.
        - Limits: native suppressed drain failures and slow-open cleanup remain native limits.
    - [x] [done] Verify repeated operations, startup and cleanup failures, processor outages, and preservation of supplied Jazz on the local runtime.
      - Evidence: [creation](../packages/stripe/test/setup/creation.test.ts), [runtime](../packages/synza/test/setup/runtime.test.ts), and [processor](../packages/stripe/test/setup/processor.test.ts) cover these lifecycle boundaries. Remaining direct-client permission and installed-package checks retain their own open items.
  - Complete when: the host can await creation and use billing under the selected lifecycle contract, without managing internal queue consumers.

Exclusions: dashboard execution, a plugin-authoring SDK, and automatic catalog publication. [Catalog](catalog.md) owns explicit `synza publish`; [Billing API](billingApi.md) owns HTTP and browser work.

Owners: [Setup](../lat.md/interfaces/setup.md), [Resource ownership](../lat.md/architecture/storage.md#resource-ownership-and-effect-bridges), [Native data access](../lat.md/architecture/authorization.md#native-data-access), [Deployment](../lat.md/architecture/deployment.md).

Dependencies: [Stripe execution](stripeExecution.md) owns processor mechanics and internal discovery recovery. Reuse [Catalog](catalog.md) wiring rather than create a second publication path. The host runs the application process, not a separate billing worker.

Limits: [process claims](../lat.md/architecture/storage.md#database-sharing-and-connections) cannot detect all aliases, separately created host Jazz, or other processes. Managed targets must remain dedicated.

Exclusions: managed Vercel storage requires separate approval; Vercel execution remains proposed. Native Jazz support does not establish Synza support. No public platform adapter or generic lifecycle framework is added.

- [x] [done] Attach generic graceful shutdown to the host lifecycle.
  - Implementation: [Promise creation](../packages/synza/src/setup/createSynza.ts) exposes `close()` and optional `onShutdown`. Effect callers own their scope under [Synza lifecycle](../lat.md/interfaces/setup.md#synza-lifecycle).
  - Outcome: explicit close and the registered callback share cooperative drainage, completion, and failure. Registration runs before startup; shutdown during startup prevents publication and awaits cleanup. Cleanup removes the registration without closing supplied Jazz.
  - Evidence: [host-shutdown scenarios](../packages/stripe/test/setup/creation.test.ts) and [public types](../packages/stripe/typetest/creation.types.ts).
  - Limits: no process-wide handlers, framework adapters, or cleanup retry. [Synza lifecycle](../lat.md/interfaces/setup.md#synza-lifecycle) owns shutdown ordering, caller responsibilities, and cancellation limits.

- [x] [done] Keep operation binding and processor assembly internal.
  - Evidence: [binding](../packages/synza/src/setup/synza.binding.ts), [runtime](../packages/synza/src/setup/synza.runtime.ts), [Stripe assembly](../packages/stripe/src/setup/stripe.runtime.ts), and [public export checks](../packages/synza/test/setup/publicExports.test.ts). Runtime owns processing, admission, and cooperative processor disposal; supplied Jazz remains host-owned.
  - Verification: [startup checks](../packages/synza/test/setup/runtime.test.ts) and [binding checks](../packages/stripe/test/setup/admission.test.ts) cover startup races, cleanup, Effect/Promise parity, denied operations, and admitted-call continuation. Native Jazz/SQLite checks cover borrowed storage; Stripe HTTP uses doubles.
  - Limits: [native artifact discovery and permission validation](../lat.md/interfaces/setup.md#host-managed-generation) apply. [Creation checks](../packages/stripe/test/setup/creation.test.ts) cover supplied-Jazz initialization and compatibility; direct-client permission isolation remains unverified.

- [x] [done] Sanitize private worker termination diagnostics.
  - Evidence: [runtime checks](../packages/synza/test/setup/runtime.test.ts) verify post-readiness admission closure, typed failure and defect classification, unknown-code redaction, shutdown defects, and silent clean interruption.
  - Scope: diagnostics contain only reason kinds and allowlisted error codes. No raw errors, messages, stacks, new public configuration, or changed cleanup outcomes.

- [x] [done] Verify local remote storage and a populated managed SQLite successor.
  - Outcome: both authentication inputs reach a local remote core; close preserves its data and leaves the authority usable. A generated additive successor preserves populated SQLite data through managed startup and reopen.
  - Evidence: [creation and close](../packages/stripe/test/setup/creation.test.ts), [local remote core](../packages/stripe/test/setup/managedRemote.test.ts), and [populated SQLite successor](../packages/stripe/test/setup/managedUpgrade.test.ts).
  - Limits: the generated additive successor is synthetic, not a historical package upgrade or billing-data conversion. Remote checks use a local core and prove fresh callback invocation after reconnect, not hosted token rotation. Stripe uses transport doubles.
  - Contract: [Setup](../lat.md/interfaces/setup.md#synza-lifecycle), [processing recovery](../lat.md/architecture/stripeExecution.md#processing-and-recovery-decisions), and [backup responsibility](../lat.md/architecture/deployment.md#backup-responsibility).

- [x] [done] Resolve production package-integration imports through cohesive, named exports.
  - Contract: [package-integration interfaces](../lat.md/interfaces/setup.md#package-integration-interfaces).
  - Outcome: production Stripe and CLI imports use Synza package APIs.
  - Evidence: [Synza identity checks](../packages/synza/test/setup/integrationExports.test.ts) and [Jiti loading](../packages/cli/test/schema.test.ts).
  - Limits: full-suite acceptance remains unverified. [Allowances](allowances.md) owns accounting acceptance verification. Installed-package execution remains blocked below.

- [ ] [blocked] Verify standard installed-package execution on Node.
  - Blocked by: private packages export raw TypeScript and have no library release build. A packed package fails native Node loading under `node_modules`; source-workspace execution does not establish installation support.
  - Complete when: distributable JavaScript, exports, and required runtime assets execute in a separate host without repository source links. A release pipeline is outside this implementation scope.
