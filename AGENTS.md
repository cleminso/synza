# Synza agent instructions

Start with [lat.md/lat.md](lat.md/lat.md).

## Contents

- [Design and code](#design-and-code)
- [Effect and Jazz](#effect-and-jazz)
- [Documentation and progress](#documentation-and-progress)

## Design and code

- Read the owning contracts before planning changes. Distinguish agreed behavior, proposals, implementation, and verified behavior.
- Follow established contracts. Ask the user about unresolved or conflicting business rules. Obtain approval before changing an agreed rule.
- Build only what the approved scope needs. Prefer direct code and descriptive domain names.
- Organize code by domain responsibility. Choose boundaries from actual dependencies and ownership.
- Extract shared code when repeated behavior has the same meaning.
- Before completion, review affected functions and callers for unclear expressions, duplication, unused code, and unnecessary abstractions.
- Verify changed behavior. Report checks performed, failures, and evidence limits.

## Effect and Jazz

- Choose Effect composition from the required behavior, dependencies, failures, and resource lifetimes.
- Before adding custom machinery, inspect suitable project, Effect, and Jazz APIs.
- Verify reference APIs against installed versions. Reference projects are evidence, not templates.
- Prefer native capabilities when their types and behavior match.
- Preserve type inference, failure meaning, interruption, and resource ownership.
- Follow Lat contracts for authorization, transaction acceptance, remote effects, and uncertain outcomes.

## Documentation and progress

- Lat owns contracts. Todo owns durable open work, blockers, and validation gaps. Link to owning documents instead of repeating rules.
- Load the `lat-md` skill before changing Lat. Update affected contracts and run `lat check`.
- Load the `todo` skill when recording progress or assessing readiness.
- Before planning implementation, follow the [implementation guide](todo.md/index.md) for focus order and cross-package work.
- Use `todo.md/<responsibility>.md` for stable concepts or responsibilities from Lat, not individual tasks or view folders.
- Use these names: `customers`, `catalog`, `subscriptions`, `allowances`, `setup`, `billingApi`, `stripeExecution`. Purchase work belongs under `subscriptions`.
- Reuse existing ledgers. Obtain approval before adding a new responsibility. Create a ledger only when durable work needs tracking, not for every contract.
- Keep each work item in one ledger. Record its state, completion condition, evidence, and validation limits. Update or close it when resolved.
- Keep contract questions in Lat. Todo links to them and tracks the work needed to resolve them.
- Do not record routine edits or session logs.
- Write documentation in terse Simplified Technical English. Preserve technical identifiers.
