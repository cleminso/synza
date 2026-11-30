# Publish the catalog

Publication makes validated offer versions available for new purchases. [[catalog|Catalog]] owns version meaning; [[stripe#Catalog publication|Stripe]] owns paid resource mappings and readiness.

## Table of contents

Follow declaration evaluation, provider publication, and accepted readiness as separate steps.

- [Goal and invocation](#goal-and-invocation)
- [Prerequisites](#prerequisites)
- [Main sequence](#main-sequence)
- [Outcomes](#outcomes)
- [Partial and unknown outcomes](#partial-and-unknown-outcomes)
- [Open decisions and evidence limits](#open-decisions-and-evidence-limits)

## Goal and invocation

The host supplies declarations. Synza evaluates their terms and uses the bound integration to publish required provider resources.

- **Goal:** make exact validated Plan versions purchase-ready without changing existing assignments.
- **Trigger:** the host runs `synza publish` as an explicit deployment step.
- **Completion:** required publication evidence and local readiness are accepted, or publication remains explicitly incomplete, failed, or blocked.

Before publishing, `synza publish` shows planned catalog changes and unfinished publication work, even when declarations are unchanged. It then publishes Free and paid Plan versions. Application startup does not publish the catalog.

The command reads `billingOptions.ts` by default; `--config` selects another module. It uses the same configuration export rules as [[setup#Integration configuration and lifecycle#Host-managed generation|generation]]. [[setup#Integration configuration and lifecycle#Catalog publication configuration|Publication configuration]] selects storage.

The preview shows the Stripe destination, resolved tax treatment, proposed terms, version decisions, and incomplete or blocked publication. It does not retain catalog rows, acquire publication claims, or mutate Stripe. Preview reserves neither versions nor provider facts; publication revalidates them.

`--dry-run` exits after preview. Otherwise, confirmation defaults to no. `--yes` skips confirmation, not validation or ownership checks. Noninteractive publication requires `--yes`; noninteractive preview requires no confirmation. Blocked publication fails without replacement provider work. A dry run can display blocked work without attempting it.

The CLI follows [[setup#Integration configuration and lifecycle#Catalog publication configuration|publication storage ownership and cleanup rules]]. Jazz initialization can open storage and apply the generated app, permissions, and reviewed migrations. A dry run is not a side-effect-free initialization check.

The CLI uses the publication library's USD default and merchant tax settings. It adds no currency or tax override flags. Library callers retain the explicit options under [[stripe#Catalog publication|Stripe publication]].

## Prerequisites

Valid declarations, resolved commercial terms, and usable storage precede publication. Paid Stripe publication also requires the configured integration scope and credentials.

- Apply [[catalog#Catalog validation|catalog validation]] before persistence or provider work.
- Resolve normalized prices, inclusion defaults, and [[catalog#Tax treatment|tax treatment]] before version comparison. Block paid publication when treatment cannot be established.
- Preserve existing versions and mappings. Use [[catalog#Version publication|version rules]] to distinguish term changes from display-only updates.
- Coordinate shared Product writes under [[stripeExecution#Publication coordination|publication coordination]] before sending them.

## Main sequence

Synza evaluates declarations locally, publishes provider resources where required, then obtains Jazz acceptance of complete mappings before paid purchase readiness.

1. Validate declarations and resolve the terms used for comparison.
2. Compare each logical Plan with retained versions. Create the next version for changed terms, or retain the version for unchanged terms. Apply name-only display updates without a new version.
3. Check publication completeness independently of declaration changes. Unchanged declarations can still require unfinished publication work.
4. For each paid Stripe Plan, coordinate shared Product work, then create, update, or resolve its Product. Reuse or create a Price with matching billing terms.
5. Establish the exact version's complete Product/Price mapping under [[stripe#Catalog publication|Stripe verification]]. Sufficient authenticated responses or retained evidence can avoid a redundant read.
6. Obtain [[storage#Jazz transaction acceptance|Jazz acceptance]] of the complete verified mapping before making the paid version purchase-ready.
7. Determine the current purchase version under [[catalog#Purchase version selection|version-number order]] while preserving Group/default constraints.

Independent Plans can publish in parallel. Within a paid Plan, the Product step precedes the Price step, including Price reuse. Free Plans require no paid Stripe resource publication.

## Outcomes

Publication changes available offer versions, not Customer assignment terms or access.

- A ready successor becomes eligible for new purchases under the current-version rule. Later completion of a lower-numbered version does not make it current.
- An incomplete successor leaves the previous ready version available.
- Existing assignments retain their exact versions. Purchases already captured in [[selectPlan|plan selection]] retain their captured terms, even when versions share a Stripe Price.
- A name-only synchronization attempt does not clear an accepted mapping. Readiness does not prove payment or subscription acceptance.

## Partial and unknown outcomes

Stripe work and Jazz acceptance do not form one transaction. Preserve known progress without treating missing evidence as confirmed failure.

- **Product complete, Price incomplete:** keep the successor incomplete. Resolve or reuse the Product before continuing the Price step.
- **Creation result unknown:** establish the original Product or Price result before another create operation. A missing mapping is not proof of noncreation.
- **Provider success, local conflict:** reevaluate local acceptance without repeating completed provider work.
- **Local acceptance unknown:** determine whether acceptance succeeded before changing readiness or issuing replacement effects.
- **Interrupted retry:** use [[stripe#Remote execution and local acceptance|the original-request retry rules]]. Lost context or an expired retry window requires reconciliation, not a fresh create.

[[stripeExecution#Completion and recovery#Catalog recovery limits|Catalog recovery]] records context best-effort; it adds no mandatory pre-call Jazz persistence gate. Recovery can require manual work and can remain blocked. No automatic recovery or completion guarantee is implied.

## Open decisions and evidence limits

The sequence describes agreed contracts, not implemented or tested publication behavior.

[[stripeExecution#Publication coordination|Coordination]] blocks overlapping Stripe writes; it selects no cross-run queue, dispatch order, or latest-name guarantee.

[[stripe#Implementation research|Stripe research]] owns matching and recovery evidence. This journey changes no records, fields, or persistence gates.
