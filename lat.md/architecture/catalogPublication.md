# Catalog publication

Publication connects exact commercial terms to usable billing choices. Provider success alone does not establish local acceptance.

## Contents

See [[publishCatalog]] for the host workflow.

- [Responsibility and authority](#responsibility-and-authority)
- [Acceptance boundaries](#acceptance-boundaries)
- [Continuation and concurrency](#continuation-and-concurrency)
- [Verification examples](#verification-examples)

## Responsibility and authority

Each owner answers a different question.

| Owner | Decision |
| --- | --- |
| Host | Which declarations, store and provider destination does the host approve? |
| [[catalog]] | Which version and cycles match? Which choices are missing? Which earlier prices have compatible commercial terms? |
| Provider integration | Which references are valid and which compatible resources can the provider reuse? The integration owns restrictions, resource organization, execution and display updates. See [[stripe#Catalog publication]]. |
| Jazz authority | Which local terms and references were accepted under [[storage#Jazz transaction acceptance]]? |

## Acceptance boundaries

Accept complete version terms and inclusions atomically. Accept a billing reference only for the exact version and choice it covers. Never expose incomplete terms or require one atomic release across the catalog.

Reuse accepted mappings on the exact version. For missing choices, check only the retained version of the same Plan with the highest lower number. Do not skip an incompatible version. Different versions need not share a Product. A shared provider reference cannot identify what a Customer bought.

## Continuation and concurrency

Retry missing work against the approved terms. Keep remote calls outside database retries. An uncertain response is not permission to replace accepted work.

Preserve accepted choices across failures and competing publications. If acceptance is uncertain, verify it or report uncertainty. Do not undo independent successes.

## Verification examples

Judge the accepted result, not the order in which publishers finish.

| Overlap or fault | Required outcome |
| --- | --- |
| Publishers submit identical terms | Accept one commercial version with one number. |
| Publishers submit distinct terms for one Plan | Assign distinct numbers. Each host can select only its matching terms. |
| A loses its acceptance response and B publishes different terms | Retrying A reuses its accepted version if present. |
| A late result conflicts with an accepted billing reference | Keep the accepted reference. Do not reinterpret captured work. |
