# Catalog implementation

Complete Catalog from host declarations to accepted purchase readiness, including paid Stripe publication. This is the first implementation scope, not a Free-only or cross-domain demo.

## Contents

Read the scope, then follow the work in dependency order.

- [Scope](#scope)
- [Work](#work)
- [Evidence](#evidence)

## Scope

A host can declare and publish Free and paid Plans. Exact versions become purchase-ready only after the required evidence and local acceptance.

Include declaration types, validation, normalized terms, retained versions, Stripe Product/Price publication, concurrency, partial progress, and uncertain outcomes. Include the Jazz wiring and public entry points needed to use this capability.

The [approved stored-state audit](subscriptions.md#transition-implementation) owns generic timestamp removal and replacement generated baselines. The verified-mapping marker and logical Plan query denormalization remain. See that item for evidence and validation limits.

Exclude Customer operations, assignment execution, allowance accounting, Checkout, financial reads, browser transport, and general webhook processing. Catalog validates allowance terms; it does not execute usage or renewals.

Existing assignments must keep their exact versions. Incomplete publication must preserve the previous ready version. [Catalog](../lat.md/domain/catalog.md) and [Publication](../lat.md/journeys/publishCatalog.md) own the rules.

## Work

Core retention, shared preview, and `synza publish` are implemented. Sandbox and cross-process verification remain open.

- [x] [done] Simplify Catalog recovery to claim-derived request identity.
  - Contracts: [Catalog recovery](../lat.md/architecture/stripeExecution.md#catalog-recovery-limits) and [pending phase](../lat.md/architecture/stripeSchema.md#publication-recovery-data).
  - Outcome: claim-derived identity reduces pending state to phase and Product name under [publication recovery data](../lat.md/architecture/stripeSchema.md#publication-recovery-data).
  - Recovery: read-only reconciliation preserves blocked claims when evidence is missing under [Catalog recovery limits](../lat.md/architecture/stripeExecution.md#catalog-recovery-limits).
  - Supersedes: the prior four-field pending representation; older evidence below does not verify this [replacement](../lat.md/architecture/stripeSchema.md#publication-recovery-data).
  - Evidence: [publication and recovery](../packages/stripe/test/catalog/publication.test.ts).
  - Limits: native Jazz and Stripe doubles establish local behavior only. Invocation-local cutoff and the accepted SDK-internal cutoff limitation remain unchanged. No persisted outcome, API/recipe versions, retry origin, sender timestamp, or new public API. Incompatible-upgrade recovery, live Stripe, abrupt crash, separate-process recovery, and existing-store migration remain unverified or excluded.

- [ ] [ready] Implement the complete Catalog capability.
  - Next action: complete configured-host validation. [Allowances](allowances.md) owns accounting acceptance verification; sandbox and cross-process checks remain separate.
  - Complete when: a host can use `synza publish` to preview and publish Free and paid versions; repeat, concurrent, incomplete, and uncertain publication satisfy the owning contracts, with explicit verification evidence.
  - Steps, in dependency order. Mark each complete only with supporting evidence:
    - [x] [done] Expose synchronous `feature` and `plan` declarations with callable Feature inclusions and inferred IDs through the [package root](../packages/synza/src/index.ts).
    - [x] [done] [Validate and normalize](../packages/synza/src/catalog/catalog.model.ts) declarations. Core retention checks catalog conflicts, currency, and supplied tax treatment before opening a Jazz transaction.
    - [x] [done] [Retain exact versions](../packages/synza/src/catalog/catalog.service.ts) in accepted Jazz transactions. Compare normalized terms and apply name-only updates without a new version. This internal operation does not publish versions.
    - [ ] Establish [Stripe publication evidence](../lat.md/interfaces/stripe.md#catalog-publication): installed SDK/API compatibility, tax resolution, and exact Price matching. Unresolved tax treatment must prevent paid publication.
      - Implemented: tax resolution, exact Price matching, and rejection of unresolved intended tax before Product or Price writes and paid readiness.
      - Remaining: record the tax-source, override, missing-setting, and exact-match rejection cases. Assert no Product or Price write or paid readiness when intended tax is unresolved. Verify consumed request and response fields for the pinned API, then confirm provider behavior in an approved sandbox. CLI and separate-process checks have separate completion criteria.
    - [x] [done] Implement [shared Product coordination](../lat.md/architecture/stripeExecution.md#publication-coordination) with a non-expiring claim. Separate-process verification remains open.
    - [x] [done] [Publish Product and Price mappings](../packages/stripe/src/catalog/publish.command.ts) through the Stripe library. Reuse matching Prices and continue incomplete versions.
    - [x] [done] Preserve remote progress and support read-only reconciliation of an unresolved request. Missing evidence leaves the claim blocked.
      - Superseding work: completed claim-derived phase recovery above owns the replacement of retained request/result fields and the obsolete retained-verified-Product example.
    - [x] [superseded] Per-attempt Catalog transport guarding is replaced by the approved [Catalog retry limitation](../lat.md/interfaces/stripe.md#agreed-rule).
    - [x] [done] [Accept readiness](../packages/synza/src/catalog/catalog.service.ts) with Jazz transactions and Group/default checks; [pure selection](../packages/synza/src/catalog/catalog.model.ts) selects the highest ready version. Stripe rereads retained mapping evidence in the same transaction.
    - [x] [done] Implement [catalog preview and publication through `synza publish`](../lat.md/journeys/publishCatalog.md#goal-and-invocation).
      - Outcome: the CLI uses the shared configuration module to preview and publish Plans. Both storage modes use owned publication connections, without runtime processing or a separate deployment file.
      - Evidence: [core evaluation](../packages/synza/src/catalog/catalog.service.ts), [Stripe preview](../packages/stripe/src/catalog/preview.query.ts), [publication command](../packages/cli/src/publish.ts), and [target acquisition](../packages/synza/src/setup/synza.storage.ts).
    - [ ] [ready] Complete configured-host validation through `synza publish`.
      - Implemented checks: native managed SQLite, lazy complete-host configuration, default-no confirmation, dry-run mutation exclusion, paid publication through a Stripe HTTP double, and unchanged blocked work.
      - Remaining: verify publication and configured-host billing acceptance separately. A completed publication does not establish successful allowance acceptance.
      - Evidence: [CLI checks](../packages/cli/test/publish.test.ts), [built host](../packages/cli/test/integration.test.ts), and [owned storage](../packages/synza/test/setup/publicationStorage.test.ts).
      - Limits: full configured-host acceptance, live Stripe, and separate-process acceptance remain unverified.

## Evidence

Public declarations, shared evaluation, Stripe publication, and local CLI boundaries have verification evidence. Full configured-host acceptance remains unverified under the publication verification item.

- Type evidence: disposable probes checked host-handle compatibility and rejection of non-JSON request parameters.
- Core runtime: disposable Jazz memory and SQLite probes passed for public imports, validation, normalization, retention, single-authority concurrency, rollback, and reopen. Retained Feature conflicts were rejected before Stripe calls.
- Stripe local checks: the installed SDK with local HTTP responses covered request fields, the version header, repeat publication, Price reuse, overlapping publishers, atomic readiness, Group default transfer, and malformed evidence.
- Retry-window probes: a transaction double verified blocked sends after Jazz waits and preserved claims and evidence. SDK-internal retries and asynchronous authentication are not guarded.
- Retained [publication checks](../packages/stripe/test/catalog/publication.test.ts) cover paginated Price reuse and duplicate-evidence rejection.
- Recovery correction supersedes the earlier saved-verified-result check. Database and Stripe doubles verified read-only reconciliation of unresolved Product and Price requests. Verified-only, duplicate, conflicting, or changed evidence keeps claims blocked. These checks cover retained state, not live request loss or cross-process acceptance.
- Limits: retained checks use native Jazz memory and Stripe HTTP doubles. Separate-process and live Stripe behavior remain unverified.
