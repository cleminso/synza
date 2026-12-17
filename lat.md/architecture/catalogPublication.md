# Catalog publication

Jazz accepts local terms and mappings. Stripe executes remote work separately; publication must preserve progress across interruption and competing publishers.

## Contents

Use [[catalog]] for declarations and offer selection, and [[publishCatalog]] for the host workflow.

- [Responsibility and authority](#responsibility-and-authority)
- [Acceptance boundaries](#acceptance-boundaries)
- [Continuation and concurrency](#continuation-and-concurrency)
- [Verification examples](#verification-examples)

## Responsibility and authority

The host authorizes publication against one Stripe destination per billing store.

| Owner              | Responsibility                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Host               | Supply declarations, storage, destination credentials, and publication approval.                                                          |
| Catalog domain     | Validate terms, assign stable version numbers, retain exact terms, and evaluate readiness and eligible defaults under [[catalog]].        |
| Jazz authority     | Accept related local terms, mappings, and readiness at their required atomic boundaries.                                                  |
| Stripe integration | Resolve Product identity, create missing resources and store compatible mappings under [[stripe#Catalog publication]]. |

## Acceptance boundaries

Accept complete version terms and inclusions atomically. Provider success alone does not establish local acceptance.

Accept exact-version/cycle mappings without replacing accepted mappings. Readiness can be derived from accepted facts; no dedicated field or separate transaction is required.

Core selects missing billing choices. When the final mapping is added, Core records publication in the same transaction. A competing publisher that finds the mapping already accepted must not repeat publication activity.

Apply [[catalog#Choose default Plans]] to the invoking host's affected Groups, including Group moves and default handoffs. When readiness uses the same validated declarations, no second uniqueness check is needed. Effective defaults are a subset of declared defaults.

A default handoff may temporarily leave no effective default; existing assignments stay unchanged. Introducing a second effective default must refuse. This is not a globally atomic offer release.

Provider calls stay outside database-only retries. [[storage#Jazz transaction acceptance]] owns authority acceptance.

Failure preserves accepted progress and stored readiness. It does not roll back Stripe resources or expose incomplete terms. Readiness alone does not make terms eligible for a host.

## Continuation and concurrency

Rerunning `push` completes missing mappings. Competing publishers must not accept conflicting mappings or replace accepted mappings.

The first accepted mapping establishes the Product ID for a logical Plan across versions in the same billing store and Stripe destination. Reject competing mappings for another Product. Use the established ID for display updates and new Prices. This establishes no cross-run queue, dispatch order, or latest-name guarantee.

Preserve established logical Plan/Product identity and accept exact-version mappings atomically. [[stripe#Catalog publication#Interrupted push]] owns resource matching and retry conditions.

## Verification examples

Response loss must not replace an accepted version or mapping.

| Fault or ordering                                                                       | Expected result                                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One paid mapping completes, then another Plan fails alongside independent Free versions | Accept readiness for versions whose checks pass. Preserve prior readiness and provider progress; report the failed or uncertain versions without claiming complete publication. |
| A default moves from Plan A to Plan B, or a Plan changes Group                          | Permit a temporary absence of a default, refuse ambiguity, and preserve retained occupancy. Accept related changes together only when their invariant requires it.              |
| Product/Price response is lost and the process restarts                                 | Complete missing mappings under the catalog retry rules; preserve established Product identity and captured terms. |
| Mapping/readiness acceptance response is lost                                           | Within that `push`, verify acceptance or report uncertainty. Do not allocate a replacement version or overwrite mappings.                                                       |
| Host A loses the response for version 1. Host B publishes different terms as version 2. | An internal retry by A keeps version 1. A new `push` of A's terms creates version 3 under [[catalog#Publish and update Plans#Plan versions]].                                   |
| Competing publishers overlap and stale results arrive                                   | Accept no conflicting mappings. Later results cannot replace an accepted mapping or change established Product identity.                                                        |
| Different versions finish publication out of order                                      | Each host still selects matching declared terms. Completion order does not substitute another version's terms.                                                                  |

Interrupted synchronization and display updates follow [[stripe#Catalog publication#Interrupted push]] and [[stripe#Display metadata]]. They require no separate catalog-recovery or reconciliation capability. [[subscription]] owns paid-lifecycle rules.
