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

Exclude Customer operations, assignment execution, allowance accounting, Checkout, financial reads, browser transport, and general webhook processing. Catalog validates allowance terms; it does not execute usage or renewals.

Existing assignments must keep their exact versions. Incomplete publication must preserve the previous ready version. [Catalog](../lat.md/domain/catalog.md) and [Publication](../lat.md/journeys/publishCatalog.md) own the rules.

## Work

Core retention and the Stripe publication library are implemented. Sandbox and cross-process verification remain open. `synza push` stays deferred.

- [ ] [ready] Implement the complete Catalog capability.
  - Next action: resolve supplied-client retry guarding. Sandbox and cross-process checks remain open.
  - Complete when: a host can use `synza push` to preview and publish Free and paid versions; repeat, concurrent, incomplete, and uncertain publication satisfy the owning contracts, with explicit verification evidence.
  - Steps, in dependency order. Mark each complete only with supporting evidence:
    - [x] [done] Expose synchronous `feature` and `plan` declarations with callable Feature inclusions and inferred IDs through the [package root](../packages/synza/src/index.ts).
    - [x] [done] [Validate and normalize](../packages/synza/src/catalog/catalog.model.ts) declarations. Core retention checks catalog conflicts, currency, and supplied tax treatment before opening a Jazz transaction.
    - [x] [done] [Retain exact versions](../packages/synza/src/catalog/catalog.service.ts) in accepted Jazz transactions. Compare normalized terms and apply name-only updates without a new version. This internal operation does not publish versions.
    - [ ] Establish [Stripe publication evidence](../lat.md/interfaces/stripe.md#catalog-publication): installed SDK/API compatibility, tax resolution, and exact Price matching. Unresolved tax treatment must prevent paid publication.
      - Implemented: tax resolution, exact Price matching, and rejection of unresolved intended tax before Product or Price writes and paid readiness.
      - Remaining: record the tax-source, override, missing-setting, and exact-match rejection cases. Assert no Product or Price write or paid readiness when intended tax is unresolved. Verify consumed request and response fields for the pinned API, then confirm provider behavior in an approved sandbox. CLI and separate-process checks have separate completion criteria.
    - [x] [done] Implement [shared Product coordination](../lat.md/architecture/stripeExecution.md#publication-coordination) with a non-expiring claim. Separate-process verification remains open.
    - [x] [done] [Publish Product and Price mappings](../packages/stripe/src/catalog/publish.command.ts) through the Stripe library. Reuse matching Prices and continue incomplete versions.
    - [x] [done] Preserve remote progress and support read-only reconciliation of an unresolved request. Missing evidence or only verified results leave the claim blocked.
    - [x] [superseded] Per-attempt Catalog transport guarding is replaced by the approved [Catalog retry limitation](../lat.md/interfaces/stripe.md#agreed-rule).
    - [x] [done] [Accept readiness](../packages/synza/src/catalog/catalog.service.ts) with Jazz transactions and Group/default checks; [pure selection](../packages/synza/src/catalog/catalog.model.ts) selects the highest ready version. Stripe rereads retained mapping evidence in the same transaction.
    - [ ] [deferred] Implement [catalog preview and publication through `synza push`](../lat.md/journeys/publishCatalog.md#goal-and-invocation) during CLI work.
    - [ ] [deferred] Verify publication through `synza push` once CLI wiring exists.

## Evidence

Public declarations, internal version retention, and the Stripe publication library have local verification evidence. CLI publication is not implemented.

- Type evidence: disposable probes checked host-handle compatibility and rejection of non-JSON request parameters.
- Core runtime: disposable Jazz memory and SQLite probes passed for public imports, validation, normalization, retention, single-authority concurrency, rollback, and reopen. Retained Feature conflicts were rejected before Stripe calls.
- Stripe local checks: the installed SDK with local HTTP responses covered request fields, the version header, repeat publication, Price reuse, overlapping publishers, atomic readiness, Group default transfer, and malformed evidence.
- Retry-window probes: a transaction double verified blocked sends after Jazz waits and preserved claims and evidence. SDK-internal retries and asynchronous authentication are not guarded.
- Retained [publication checks](../packages/stripe/test/catalog/publication.test.ts) cover paginated Price reuse and duplicate-evidence rejection.
- Recovery correction supersedes the earlier saved-verified-result check. Database and Stripe doubles verified read-only reconciliation of unresolved Product and Price requests. Verified-only, duplicate, conflicting, or changed evidence keeps claims blocked. These checks cover retained state, not live request loss or cross-process acceptance.
- Limits: retained checks use native Jazz memory and Stripe HTTP doubles. Separate-process and live Stripe behavior remain unverified.
