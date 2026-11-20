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

Start with declarations. The steps below belong to one complete scope; finishing an early step does not make Catalog complete.

- [ ] [ready] Implement the complete Catalog capability.
  - Next action: implement synchronous `feature` and `plan` declarations and their inferred types.
  - Complete when: a host can use the public interface to publish Free and paid versions; repeat, concurrent, incomplete, and uncertain publication satisfy the owning contracts, with explicit verification evidence.
  - Steps, in dependency order. Mark each complete only with supporting evidence:
    - [ ] Implement the [declaration interface](../lat.md/interfaces/declarations.md), callable Feature inclusions, and usable public exports.
    - [ ] Implement [catalog validation and normalization](../lat.md/domain/catalog.md): Feature kinds, units, inclusion terms, resolved defaults, Groups, prices, currency, and tax treatment. Reject invalid declarations before effects.
    - [ ] Establish [Stripe publication evidence](../lat.md/interfaces/stripe.md#catalog-publication): installed SDK/API compatibility, tax resolution, and exact Price matching. Unresolved tax treatment must prevent paid publication.
    - [ ] Implement retained exact versions, term comparison, display-only updates, and accepted local catalog writes using the existing [billing schema](../packages/synza/src/jazz/billing.schema.ts).
    - [ ] Select and verify [shared Product coordination](../lat.md/architecture/stripeExecution.md#publication-coordination) across overlapping publishers and versions.
    - [ ] Implement [Stripe publication](../lat.md/interfaces/stripe.md#catalog-publication): complete Product work before creating or reusing matching Prices; resume incomplete publication even when declarations are unchanged.
    - [ ] Implement [publication recovery limits](../lat.md/architecture/stripeExecution.md#completion-and-recovery): retained remote progress, original-request reconciliation, and confirmed versus unknown outcomes. Do not add automatic catalog recovery.
    - [ ] Implement [purchase-ready version selection](../lat.md/domain/catalog.md#purchase-version-selection) only after required [Jazz acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance). Completion order must not override version order or Group/default constraints.
    - [ ] Connect the capability to a usable public invocation after the user settles [publication invocation](../lat.md/journeys/publishCatalog.md#goal-and-invocation). Do not assume startup publication or invent a public command. If the chosen invocation requires broader lifecycle work, agree that scope before adding it.
    - [ ] Verify declarations, inferred types, synchronous rejection, version retention, repeat/concurrent publication, Price reuse, incomplete successors, and uncertain remote/local outcomes through the public interface.
  - Decision dependency: publication invocation remains unresolved. It gates public integration, not declaration work. Keep the decision in its Lat owner.

## Evidence

Catalog table and payload declarations exist. Runtime publication and public declaration exports are not implemented.

- Reuse the [core schema](../packages/synza/src/jazz/billing.schema.ts), [core payloads](../packages/synza/src/jazz/billing.payloads.ts), and [Stripe schema](../packages/stripe/src/jazz/stripe.schema.ts) where they fit the contracts.
- Validation: no Catalog runtime or compiler verification has been run. Existing schema declarations do not establish a usable capability.
- Verification method does not require introducing a retained test suite. Record source, compiler, runtime, and provider evidence separately.
