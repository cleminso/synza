# Synza agent instructions

Start with [lat.md/lat.md](lat.md/lat.md).

## Contents

- [Design and code](#design-and-code)
- [Testing](#testing)
  - [When to add a test](#when-to-add-a-test)
  - [Assertions and failures](#assertions-and-failures)
  - [When to stop](#when-to-stop)
- [Effect and Jazz](#effect-and-jazz)
- [Documentation and progress](#documentation-and-progress)

## Design Principles

- **YAGNI**: Don't build it until you need it.
- **DRY**: Extract patterns after second duplication, not before.
- **Fail Fast**: Explicit errors beat silent failures.
- **Simple First**: Write the obvious solution, optimize only if needed.
- **Delete Aggressively**: Less code = fewer bugs.
- **Semantic names:** Use descriptive variable, parameter, and API endpoint names. Prefer clarity for human and agents over brevity: `waitUntilObjectIsSaved`, not `wait`.

## Design and code

- Read the owning contracts before planning changes. Distinguish agreed behavior, proposals, implementation, and verified behavior.
- Follow established contracts. Ask the user about unresolved or conflicting business rules. Obtain approval before changing an agreed rule.
- Build only what the approved scope needs. Use one domain term per concept in Synza APIs, models, and storage. Name identifiers and amounts to make their role and units clear.
- Use folder-relative filenames, descriptive exports, recognizable entry points, and useful `<name>.<kind>.ts` suffixes. Repeat domain terms only for clarity. Keep related behavior together; naming does not justify splits.
- Before assigning code or test ownership, read the [Responsibility map](lat.md/domain/domain.md#responsibility-map) and follow its action links. Use contracts and actual dependencies.
- Before choosing modules or abstractions, read [Domain building blocks](lat.md/architecture/boundaries.md#domain-building-blocks). Use required behavior and guarantees, not fixed templates.
- Before broad structural changes, present a complete move-or-keep map covering affected source, tests, fixtures, generated files, exports, configuration, and documentation references.
- Distinguish ownership moves from simplification. Support simplification claims with removed dependencies, cycles, duplication, or wrappers.
- Extract shared code when repeated behavior has the same meaning.
- Before completion, trace affected operations and callers. Check for unclear expressions, duplication, unused code or error variants, redundant wrappers, and unnecessary abstractions. Distinguish style preferences from defects.
- Use named package APIs for production imports and re-exports between packages. In Synza and Stripe source, use package-local `#folder/file.ts` imports instead of parent-relative imports. Keep `./` imports, test fixtures, and filesystem paths relative. Use `synza/effect` for host-facing Effect imports. Follow [package-integration interfaces](lat.md/interfaces/setup.md#package-integration-interfaces).

## Testing

- Place tests by their protected guarantee. Match source responsibility folders, including notification-driven domain tests. Do not split cohesive suites to mirror source files.
- For rename/move-only changes, preserve assertions, scenarios, fixture exports, and generated data. Update imports, discovery, diagnostics, and evidence links together.

### When to add a test

Within approved implementation scope, agents may add or update focused tests without separate per-test approval when:

- Fixing a confirmed contract violation.
- Adding or changing observable behavior.
- Changing transaction, persistence, retry, or ownership boundaries.
- Refactoring code whose failure could affect money, access, or replay.

Reuse existing checks and fixtures. New harnesses, dependencies, or broad backfills need approval unless already in scope. Use disposable probes for exploration.

### Assertions and failures

- Each test must protect an agreed Lat guarantee. Link non-obvious assertions to their owning contract.
- For bug fixes, first confirm a contract violation, then add a failing regression check before changing production code.
- Classify failures as implementation defects, wrong expectations, or invalid fixtures. Change production only for confirmed in-scope defects. Obtain approval for scope or contract changes.
- Use runtime tests for executed behavior and compiler checks for type contracts.
- Verify changed import resolution in the compiler and affected runtimes/builds. TypeScript path mappings alone do not establish runtime support.
- Assert results, preserved state, and forbidden effects. Avoid private call-sequence assertions and production abstractions added only for mocks.
- For coordination and recovery, inject failures between dependent steps and during evidence persistence. Verify reentry across changed boundaries and preserved operation identity.
- Prefer real Jazz storage for storage guarantees. Review test expectations separately from implementation.
- Keep local checks separate from browser and live-provider e2e. External integrations remain opt-in and require approval.
- Report compiler, local execution, and real integration results separately. Name test doubles and unverified guarantees.

### When to stop

Stop when focused checks cover the agreed guarantees and required validation passes. Do not expand scope for coverage targets or one test per helper. Report gaps and blockers.

## Effect and Jazz

- Choose Effect composition from behavior, dependencies, failures, and resource lifetimes. Use `Effect.fn` or `Effect.fnUntraced` for reusable generator functions. Use `Effect.gen` for effect values and inline callbacks; keep pure decisions as ordinary functions separate from database and provider I/O.
- Before custom validation, retry, guard, or resource code, inspect suitable project utilities and installed Effect and Jazz APIs.
- Verify reference APIs against installed versions. Reference projects are evidence, not templates. Distinguish dependency versions, protocol version pins, and tested compatibility.
- Prefer native APIs after establishing semantic equivalence, including null handling, type inference and narrowing, validation, failure meaning, identity, interruption, and resource ownership.
- Follow Lat contracts for authorization, transaction acceptance, remote effects, and uncertain outcomes.

## Documentation and progress

- Lat owns contracts. Todo owns durable open work, blockers, and validation gaps. Link to owning documents instead of repeating rules.
- Link non-obvious business logic to its owning Lat contract with `// @lat: [[topic#Heading]]` references. Add short comments that explain the reason, business constraints, or important trade-offs. Explain why, not what the code does. Scope guarantee claims to the code being described. Keep the full contract in Lat.
- Load the `lat-md` skill before changing Lat. Update affected contracts and run `lat check`.
- Load the `todo` skill when recording progress or assessing readiness.
- Before planning implementation, follow the [implementation guide](todo.md/index.md) for focus order and cross-package work.
- Use `todo.md/<responsibility>.md` for stable concepts or responsibilities from Lat, not individual tasks or view folders.
- Use these names: `customers`, `catalog`, `subscriptions`, `allowances`, `setup`, `billingApi`, `stripeExecution`. Purchase work belongs under `subscriptions`.
- Reuse existing ledgers. Obtain approval before adding a new responsibility. Create a ledger only when durable work needs tracking, not for every contract.
- Keep each work item in one ledger. Record its state, completion condition, evidence, and validation limits. Update or close it when resolved.
- Keep contract questions in Lat. Todo links to them and tracks the work needed to resolve them.
- Keep documentation to durable contracts, outcomes, evidence links, blockers, and validation limits. Report test counts, command results, review status, and routine session details in responses only.
- Write documentation in terse Simplified Technical English. Preserve technical identifiers.
