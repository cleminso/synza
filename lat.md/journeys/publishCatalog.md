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

Preview the store, provider destination, normalized terms, matching versions, choice readiness and known refusals. Preview makes no catalog or provider writes. It does not reserve a version or guarantee readiness.

## Publish offers

Obtain approval after preview, including [[cli#Non-interactive approval]] for unattended runs. Recheck relevant facts after approval. Refuse invalid configuration, invalid declarations and retained Feature conflicts before catalog or provider writes.

Publish Free offers locally. For paid offers, the integration supplies the billing references under [[catalogPublication#Acceptance boundaries]].

## Handle partial results and retry

Report each requested offer and billing choice. Distinguish the result of this attempt from accepted readiness.

| Outcome | Report |
| --- | --- |
| All requested choices are ready and required checks passed | Complete. |
| A required operation failed | Identify the failure and any ready choices. Do not report complete success. |
| A required outcome is unknown | Identify the uncertain work separately from confirmed results. |
| Only a display update failed or is uncertain | Report it separately. Commercial readiness is unchanged. |

Rerun `push` with the same declarations to finish missing work. See [[catalogPublication#Continuation and concurrency]].

## Acceptance scenarios

The host can act on partial results without repeating accepted work.

| Scenario | Expected outcome |
| --- | --- |
| Decline after authorized storage preparation | Keep prepared storage. Make no catalog or provider changes. |
| Monthly succeeds, annual fails | Report partial publication. Monthly remains selectable. Retry the missing annual choice. |
| One paid Plan fails alongside an independent Free Plan | Keep the accepted Free offer available. |
