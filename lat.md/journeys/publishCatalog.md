# Publish the catalog

The host publishes declared offers. New purchases and Free defaults use matching ready terms; existing billing keeps its captured terms.

## Contents

Run `push` after declaring offers; retry it to finish interrupted publication.

- [Before push](#before-push)
- [Publish offers](#publish-offers)
- [Handle partial results and retry](#handle-partial-results-and-retry)
- [Acceptance scenarios](#acceptance-scenarios)

## Before push

The host supplies declarations, configured currency, prepared compatible storage, and a Stripe destination for paid offers.

The [[catalog#Register Plans|example catalog]] publishes Free, Go, Go Plus, and the credit pack. Only the three paid offers need Stripe mappings.

Prepare and authorize storage under [[cli#Setup paths]] and [[cli#Storage authorization and preview]]. Preview and approve catalog mutation under [[stripe#Configuration and preview]].

## Publish offers

Local retention precedes Stripe synchronization. Publication is not one atomic operation.

1. Validate and normalize declarations.
2. Check retained Features under [[catalog#Validate declarations]].
3. Compare each Plan with its latest retained version. Reuse unchanged versions or retain new ones.
4. Synchronize paid versions with Stripe. Free versions need no Stripe resources.
5. Verify and accept required provider mappings and version readiness.
6. Report complete, partial, or uncertain publication.

[[catalog#Publish and update Plans#Plan versions]] owns version changes. [[catalogPublication#Acceptance boundaries]] owns acceptance; [[stripe#Catalog publication]] owns provider verification.

## Handle partial results and retry

Report complete success only if every requested version is ready and all required checks in this `push` pass. For each version, distinguish stored readiness from failed or uncertain verification. Report [[stripe#Display metadata|display synchronization]] separately.

Rerun `push` to verify resources and finish missing mappings, even when declarations are unchanged. Preserve accepted progress under [[stripe#Catalog publication#Interrupted push]].

## Acceptance scenarios

Publication can fail after storage preparation or partial provider progress.

| Scenario                                                                       | Expected observation                                                                                                                                                                                      | Rule owner                                                                              |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Push valid Free and paid Plans                                                 | Save complete terms, synchronize required Stripe resources, and make verified versions available for new purchases. Existing assignments stay unchanged. Free-only publication needs no Stripe resources. | [[catalog#Publish and update Plans#Purchase selection]], [[stripe#Catalog publication]] |
| Push unchanged or changed declarations                                         | Reuse unchanged versions; retain new versions for changed terms. Name-only changes do not create versions or replace Prices.                                                                              | [[catalog#Publish and update Plans#Plan versions]], [[stripe#Display metadata]]         |
| Push invalid declarations or removed configuration                             | Refuse clearly before catalog writes or Stripe mutation; preserve existing state.                                                                                                                         | [[catalog#Validate declarations]], [[stripe#Configuration and preview]]                 |
| Run catalog-only preview or decline publication                                | Make no catalog or Stripe writes. Authorized storage preparation can publish the prepared Jazz schema, permissions, and migrations; catalog cancellation does not undo it.                                | [[stripe#Configuration and preview]], [[cli#Storage authorization and preview]]         |
| One Plan's Stripe creation or required verification fails                      | Report partial or uncertain publication. Independent versions can become ready; preserve prior readiness and confirmed progress.                                                                          | [[catalog#Publish and update Plans#Purchase selection]]                                 |
| Go is ready. A new `push` finds its Stripe Price inactive or cannot verify it. | Preserve readiness and the mapping. Report failed verification for an inactive Price or uncertain verification for missing evidence.                                                                      | [[stripe#Catalog publication]]                                                          |
| Rerun after failure or an uncertain response                                   | Verify resources and complete missing mappings even with unchanged declarations. Preserve accepted mappings and captured terms.                                                                           | [[stripe#Catalog publication#Interrupted push]]                                         |
| Product name synchronization fails                                             | Report the display failure separately from commercial readiness.                                                                                                                                          | [[stripe#Display metadata]]                                                             |

See [[catalog#Examples]] for declaration matching and defaults, [[stripe#Catalog publication#Verification examples]] for provider checks, and [[catalogPublication#Verification examples]] for response loss and competing publishers.
