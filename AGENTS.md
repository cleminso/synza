# Synza agent instructions

Start with [Lat](lat.md/lat.md) for approved behavior and [Todo](todo.md/index.md) for implementation progress. Distinguish proposals, contracts, implementation, and verified behavior.

## Contents

- [Design principles](#design-principles)
- [Implementation approach](#implementation-approach)
- [Execution simplicity](#execution-simplicity)
- [Design and code](#design-and-code)
- [Effect and Jazz](#effect-and-jazz)
- [Testing](#testing)
- [Reference projects](#reference-projects)
- [Documentation and progress](#documentation-and-progress)
- [Voice](#voice)

## Design principles

- **Reuse first:** Inspect comparable operations. Extend the existing owner. Share decisions only when they have the same meaning.
- **Fail Fast:** Prefer explicit errors over silent failures.
- **Simple first:** Start with the smallest correct change. Apply the [necessity test](#execution-simplicity) before adding or removing mechanisms.
- **Semantic names:** Prefer clarity over brevity. Use `waitUntilObjectIsSaved`, not `wait`.

## Implementation approach

- Use the [responsibility map](lat.md/domain/domain.md#responsibility-map) to find the owning contracts. Keep related business decisions together.
- Resolve engineering details within approved scope. When implementation reveals gaps in Lat, clarify existing rules, add examples, or document verified technical constraints without changing approved behavior.
- Get approval before changing scope, resolving conflicting business rules, or introducing or changing business behavior. Record the decision in the owning Lat contract before writing tests or code for it. Never change a contract solely to justify an implementation.
- Enforce each rule at the boundary that owns the decision. If Lat requires work that adds no protection, explain the trade-off and request a contract change before proceeding.

## Execution simplicity

- Trace the request through acceptance before splitting the work. Simplify the workflow before optimizing individual queries.
- Read each required fact once per consistency boundary. At acceptance, recheck only facts that can change and affect the decision.
- For consequential additions, identify the existing pattern, the guarantee it cannot meet and the failure the simpler alternative permits. Apply this test to checks, abstractions, callbacks, dependencies, stored facts, I/O and recovery. Do not add a mechanism for a hypothetical consumer.
- Before removal, check callers, Lat, Todo and Git history. Do not delete code only because it has no current caller. Preserve justified preparation for an approved, named consumer. If intent is unclear, report the uncertainty instead of deleting it.
- For substantial workflow changes, measure database reads, writes, transactions and remote requests before and after on the same representative paths. Distinguish estimates from measurements and logical calls from physical round trips. Never weaken correctness to meet a count.
- Before adding defensive complexity, establish that the failure is reachable under supported conditions. Distinguish reproduced failures, documented risks, constructed scenarios and unsupported configurations. Verify consequential provider assumptions through authoritative documentation or focused experiments when necessary. Do not generalize exceptional uncertainty into routine validation, persistence or recovery. Prefer explicit limitations when they preserve approved guarantees.

## Design and code

- Use one domain term per concept. Name IDs by role and amounts by unit. Use folder-relative filenames, descriptive exports, and `<name>.<kind>.ts` where useful.
- In every package, [group code by business responsibility](.agents/traits/organize-by-business-responsibility.md) and [show the main workflow before supporting details](.agents/traits/order-code-top-down.md).
- [Start each hand-written source file with one sentence about its purpose](.agents/traits/explain-file-purpose.md). Skip tests and generated files. Use inline comments for local technical constraints and trade-offs.
- Derive schema fields, relations, and indexes from required operations and guarantees. Reuse existing facts. See [Storage](lat.md/architecture/storage.md#billing-state).
- Use [named package APIs](lat.md/interfaces/runtime.md#package-integration-interfaces) for cross-package production imports and re-exports. In Synza and Stripe, replace parent-relative source imports with `#folder/file.ts`. Keep `./`, test fixtures, and filesystem paths relative. Use `synza/effect` for host-facing Effect imports.
- Before broad restructuring, present a move-or-keep map for source, tests, fixtures, generated files, exports, configuration, and documentation links. Move files rather than recreate them. Use working-tree moves unless `git mv` is explicitly approved. Never disturb staged entries.
- For moves alone, preserve scenarios, assertions, fixture exports, and generated data. Update imports, discovery, diagnostics, and evidence links together.
- Review the complete diff and affected callers before requesting independent review. Apply [simplification and review](.agents/review.md#simplification-and-review). Moving code alone is not simplification.

## Effect and Jazz

- For changed TypeScript, [select the relevant review questions](.agents/review.md) and [apply the matching traits](.agents/README.md). The [Oxlint rules](vite.config.mts) cover only part of these traits. Report confirmed violations and justified exceptions.
- Keep pure decisions separate from I/O. Use `Effect.fn` or `Effect.fnUntraced` for reusable generators and `Effect.gen` for effect values and inline callbacks.
- Before writing validation, guards, retries, or resource management, inspect project utilities and installed APIs. Prefer native behavior when null handling, types, failures, identity, interruption, and ownership match.
- Follow Lat for authorization, transaction acceptance, remote effects, and uncertain outcomes.

## Testing

- Group suites by operation or guarantee under `packages/<package>/test`, following responsibility folders even for notification-driven work.
- Add a test only when it protects an agreed guarantee against a credible failure that existing checks miss. Prefer real operations. Fake only external boundaries.
- Reuse fixtures. New harnesses, dependencies, and broad backfills require approval.
- For bugs, confirm the contract violation and write a failing regression check first. Distinguish defects from wrong expectations and invalid fixtures. Change production only for confirmed in-scope defects.
- Review expectations independently. Assert agreed outcomes, preserved state, and forbidden effects, not private call sequences. Avoid production abstractions solely for mocks.
- Look for counterexamples where one path passes but another violates the same guarantee. Vary only the conditions that distinguish those paths.
- Test limits at the stage the contract specifies. When uniqueness depends on normalization, test distinct inputs that normalize to the same value.
- Use real Jazz for storage, acceptance, and replay. For recovery, inject failures between dependent steps and during evidence persistence. Control ordering with gates and virtual clocks. Verify reentry and operation identity.
- Run `pnpm check` from the root. It excludes demo code and skips Stripe schema generation. Verify changed imports in affected builds or runtimes.
- Keep public type signatures readable. For each new or changed public TypeScript API, inspect Quick Info from the workspace TypeScript language server at imports, call sites, and inferred results. Preserve literal inference. Check that implementation details and truncation do not hide the public type signature. Compiler checks alone do not verify this.
- Report compiler, local, browser, and live-provider results separately. External integrations require approval. Name test doubles, gaps, and blockers. Stop when focused checks cover the guarantees and required validation passes.

## Reference projects

Consult references for concrete questions, not as templates. Use Better Auth for configuration and API composition, Jazz for storage, and Effect for execution and resource lifetimes. Verify APIs against installed versions. Distinguish protocol pins from tested compatibility.

## Documentation and progress

- Follow [document ownership](lat.md/lat.md#document-ownership). Load `lat-md` before editing Lat.
- Lat citations are optional project-wide. Agents must cite the owning section beside each new or changed operation or test that implements or verifies a non-obvious billing rule. Use `// @lat: [[topic#Section]]`. Avoid duplicate citations and file-level lists.
- Run `lat check` after changing Lat or its references. Verify that the cited behavior matches the contract with focused checks. A valid link alone proves no behavior.
- Update the existing [Todo capability](todo.md/index.md#work-method) when its status, evidence, or blockers change. Link to Lat. Skip routine progress comments, copied checklists, and placeholder `TODO`s in source.

## Voice

- Write terse Simplified Technical English. Preserve technical identifiers.
- **Clear over clever:** Use Customer, Plan, and Feature, not CustomerManagerV2Provider.
- Use short, direct sentences. Avoid marketing language.
- **Show the code:** Prose sets context. Code proves it.
- **Sharp, not loud:** Minimal radii, dashed dividers, mono for metadata. Precise, never decorative.
