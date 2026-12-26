# Synza agent instructions

Start with [Lat](lat.md/lat.md) for approved behavior and the affected [Todo capability](todo.md/index.md) for progress. Distinguish proposals, contracts, implementation and verified behavior.

## Contents

- [Scope](#scope)
- [Code changes](#code-changes)
- [Testing](#testing)
- [Stripe experiments](#stripe-experiments)
- [Documentation](#documentation)

## Scope

- Audits are read-only. Agree on scope, approach and acceptance criteria. Wait for explicit approval before editing. Record HEAD, staged, unstaged and untracked state separately. Preserve staged and unrelated work.
- Use the [responsibility map](lat.md/domain/domain.md#responsibility-map). Resolve engineering details within scope. Stop for approval if scope expands, rules conflict or a guarantee needs changing. Record approved behavior in its owning contract before tests or code. Never change Lat to justify code.
- Before removal, check callers, Lat and Todo, including approved future consumers. Consult history if intent is unclear or a known defect could return. Report unresolved uncertainty instead of deleting.
- For substantial workflow changes, measure reads, writes, transactions and remote requests before and after on the same paths. Separate estimates from measurements and logical calls from round trips. Preserve correctness.

## Code changes

- For operation design, start with the owning commercial contract and [workflow](lat.md/anatomy.md). Apply [representation rules](lat.md/architecture/boundaries.md#commercial-representations) and the [cookbook](lat.md/cookbook.md). Inspect installed APIs. Use existing code and reference projects as evidence, not templates. Distinguish protocol pins from tested compatibility.
- Before adding a function, type, schema or abstraction, search for the rule's owner, its callers and comparable operations. [Reuse or compose](.agents/traits/reuse-by-responsibility.md) existing code. If this cannot meet a required guarantee, identify the gap before writing another implementation.
- Treat the approved design as acceptance criteria. [Review the complete workflow](lat.md/cookbook.md#review-the-complete-workflow) for architectural compliance separately from commercial correctness. If a guarantee requires a different design, show the conflict and obtain approval before deviating.
- Group code by business responsibility. Show the workflow first. Start hand-written source files, except tests, with a purpose sentence. Use [selected traits](.agents/README.md) for details. Name IDs by role, amounts by unit and files relative to their folder. Use one domain term per concept.
- Use [named package APIs](lat.md/interfaces/runtime.md#package-integration-interfaces) across production packages and `synza/effect` for host-facing Effect imports. In Synza and Stripe, use `#folder/file.ts` instead of parent-relative source imports. Keep `./`, fixtures and filesystem paths relative.
- Before broad restructuring, show what moves or stays, including tests, fixtures, generated files, exports, configuration and links. Move files in the working tree, not the index. Preserve scenarios, assertions, fixture exports and generated data. Update imports, discovery, diagnostics and evidence links together.
- Inspect the complete diff and affected callers before independent review. Apply relevant [review questions](.agents/review.md). Report confirmed issues and justified exceptions.

## Testing

- Group tests by operation or guarantee under `packages/<package>/test`. Reuse fixtures. Get approval for new harnesses, dependencies, broad backfills and external integrations.
- Add tests for credible gaps in approved guarantees. For bugs, distinguish defects from invalid fixtures or expectations. Reproduce the violation with a failing test before changing production code.
- Review assertions independently. Check outcomes, preserved state and forbidden effects, not private sequences. Compare paths that differ in one decisive condition. Test limits at the specified stage, including distinct inputs that normalize to the same value.
- Use real operations and Jazz for storage, acceptance and replay. Fake only external boundaries. Do not add production abstractions solely for mocks. For recovery, inject failures between dependent steps and during evidence persistence. Use gates and virtual clocks to check ordering, reentry and operation identity.
- For new or changed public TypeScript APIs, inspect workspace language-server Quick Info at imports, calls and inferred results. Check literal inference, readability, hidden implementation details and truncation. Compilation alone is insufficient.
- Run `pnpm check` at the root. It excludes demo code and checks both packages' Jazz bindings without regenerating them. Verify changed imports in affected builds or runtimes. Report compiler, local, browser and live results separately. Name doubles, gaps and blockers.

## Stripe experiments

Check [Stripe contracts and the API pin](lat.md/interfaces/stripe.md) against official documentation. Request an experiment only if unresolved outcomes would change a decision. Explain what each would change.

- Obtain approval for the environment, calls, resources and cleanup. This does not authorize production access, credential changes, repository edits or a permanent harness.
- Confirm an isolated sandbox and test mode before any mutation. Stop if uncertain. Use synthetic data and test payment methods. Never print keys, client secrets or payment links.
- Prefer Stripe CLI for reproducible requests. Use Stripe MCP only for inspection after verifying its sandbox independently. Do not assume it shares the CLI profile.
- Pin the request version. Record the webhook version separately. Use a Test Clock where supported. Vary one condition per run. Compare actual resources and emitted events. Fixtures prove neither delivery nor event content.
- Delete or archive only experiment resources. Report leftovers, evidence limits and blockers.

## Documentation

- Write terse Simplified Technical English. Preserve identifiers. Follow [document ownership](lat.md/lat.md#document-ownership). Load `lat-md` before editing Lat.
- For each new or changed operation or test implementing or verifying a non-obvious billing rule, cite its owner beside the relevant code: `// @lat: [[topic#Section]]`. Avoid duplicate citations and file-level lists.
- Run `lat check` after Lat or reference changes. Check cited behavior separately. Update [Todo](todo.md/index.md#work-method) only when status, evidence or blockers change. Avoid routine progress notes and placeholder `TODO`s.
