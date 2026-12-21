# Applying Synza and Effect traits

The [traits](traits/) come from [devinjameson/effect-traits at `b85cebcae094f12fb21252d480bb024a2ad29349`](https://github.com/devinjameson/effect-traits/tree/b85cebcae094f12fb21252d480bb024a2ad29349/.agents/traits), except for the Synza traits below. Keep upstream files unchanged. Review diffs before updating the source commit.

The upstream exception is [space-control-flow-by-phase](traits/space-control-flow-by-phase.md), from [4ca5a38](https://github.com/devinjameson/effect-traits/blob/4ca5a38761e2dd27f37449328e104a812fb6e4cf/.agents/traits/space-control-flow-by-phase.md).

- Code organization: [organize-by-business-responsibility](traits/organize-by-business-responsibility.md), [order-code-top-down](traits/order-code-top-down.md), [explain-file-purpose](traits/explain-file-purpose.md), [group-guards-by-invariant](traits/group-guards-by-invariant.md).
- Architecture: [keep-workflow-ownership-explicit](traits/keep-workflow-ownership-explicit.md).
- Data and types: [use-decoded-values](traits/use-decoded-values.md), [prefer-direct-results](traits/prefer-direct-results.md), [keep-signatures-precise](traits/keep-signatures-precise.md).
- [Failures and diagnostics](../lat.md/architecture/boundaries.md#failures-and-diagnostics): [preserve-failure-meaning](traits/preserve-failure-meaning.md), [translate-errors-at-the-boundary](traits/translate-errors-at-the-boundary.md), [carry-typed-recovery-context](traits/carry-typed-recovery-context.md).

Apply each trait to its stated subject. Examples illustrate the rule; they do not require new dependencies or architecture. [Lat](../lat.md/lat.md) and [project instructions](../AGENTS.md) take precedence.

Use the [review guide](review.md) to select questions for the affected workflow. Follow the links to the relevant contracts and traits. Check other traits when their subjects also match the change.

- For the opening purpose sentence, apply [explain-file-purpose](traits/explain-file-purpose.md). Apply [explain-surprises-not-statements](traits/explain-surprises-not-statements.md) to other comments within its scope.
- Synza accepts exhaustive TypeScript switches for closed unions.
- Preserve public error contracts. Distinguish failure reasons when callers need different responses. Keep absence, access failure and uncertain outcomes distinct.
- [Tag each failure reason](traits/tag-each-failure-reason.md) without requiring a class per reason. When callers recover the same way, use tagged reasons within one error.
- Name errors after the observed failure. Multiple payment matches do not prove duplicate charges.
- When defaults affect inference, compare inferred results with runtime behavior for omitted, explicitly `undefined` and conditional inputs where allowed.
- Prefer native Schema checks over equivalent guards. Keep each rule where the required facts are available. Avoid repeating checks on the same validated values.
- Review shared guarantees across affected paths, not only changed lines. Verify that reuse preserves each operation's contract.
- Confirm findings against repository evidence. Check related paths for the same defect before recommending corrections.
