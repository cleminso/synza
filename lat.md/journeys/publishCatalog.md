# Publish the catalog

The host runs `push` to make declared offers available. [[catalog#Publish and update Plans#Purchase selection]] governs ordinary selection.

## Contents

Publication can succeed for some choices and fail for others.

- [Before push](#before-push)
- [Publish offers](#publish-offers)
- [Handle partial results and retry](#handle-partial-results-and-retry)
- [Acceptance scenarios](#acceptance-scenarios)

## Before push

Use the shared [[runtime#Integration configuration and lifecycle#Catalog publication configuration|publication configuration]]. Follow [[cli#Storage authorization and preview]] for storage preparation.

`previewCatalog()` shows the store, provider destination, normalized terms, matching versions and missing choices. Preview makes no catalog or provider writes. It does not reserve a version or guarantee readiness.

## Publish offers

The caller controls approval, including [[cli#Non-interactive approval]] for unattended runs. `syncCatalog()` uses registered declarations, not preview results. Reject invalid configuration and declarations at registration. Check retained Features when accepting each Plan.

Publish Free offers locally. For paid offers, the integration supplies the billing references under [[catalogPublication#Acceptance boundaries]].

## Handle partial results and retry

Stop on the first required failure. Report uncertainty if acceptance is unknown. Keep accepted work. Preview again to inspect availability. Display warnings do not affect availability.

Keep the Plan ID, the billing choice when applicable, and all display warnings in the private failure details. Include warnings from the failing Plan. Preserve the original failure classification.

Rerun `push` with the same declarations to finish missing work. See [[catalogPublication#Continuation and concurrency]].

## Acceptance scenarios

The host can act on partial results without repeating accepted work.

| Scenario | Expected outcome |
| --- | --- |
| Decline after authorized storage preparation | Keep prepared storage. Make no catalog or provider changes. |
| Monthly succeeds, annual fails | Report failure. Monthly remains selectable. Retry the missing annual choice. |
| A paid Plan fails after a Free Plan | Keep the accepted Free offer available. Do not process subsequent Plans. |
