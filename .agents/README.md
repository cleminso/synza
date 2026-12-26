# Synza traits

Apply only the linked traits when their subject changes. Other upstream files are inactive. [Project instructions](../AGENTS.md) and [Lat](../lat.md/lat.md) take precedence.

- Placement and reading order: [business responsibility](traits/organize-by-business-responsibility.md), [workflow first](traits/order-code-top-down.md), [opening sentence](traits/explain-file-purpose.md).
- Reuse and composition: [shared rules](traits/reuse-by-responsibility.md), [TypeScript annotations and inference](traits/prefer-direct-types.md).
- Naming: [files, functions and types](traits/name-by-responsibility.md). When extracting a decision, [name the domain decision](traits/name-domain-decisions.md).
- Local decisions: [guards](traits/group-guards-by-invariant.md), [direct results](traits/prefer-direct-results.md), [pure predicates](traits/keep-predicates-pure.md).
- Effect: [time and randomness](traits/read-time-and-randomness-through-effect.md), [Effect tests](traits/test-effects-with-effect-vitest.md).

Placement, reading order, reuse by responsibility, naming by responsibility, guards and direct results are local traits. Keep upstream copies unchanged. Review diffs before updating [effect-traits](https://github.com/devinjameson/effect-traits/tree/b85cebcae094f12fb21252d480bb024a2ad29349/.agents/traits). The vendored `space-control-flow-by-phase` comes from [4ca5a38](https://github.com/devinjameson/effect-traits/blob/4ca5a38761e2dd27f37449328e104a812fb6e4cf/.agents/traits/space-control-flow-by-phase.md).
