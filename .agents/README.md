# Applying Effect traits

The [traits](traits/) come from [devinjameson/effect-traits at `b85cebcae094f12fb21252d480bb024a2ad29349`](https://github.com/devinjameson/effect-traits/tree/b85cebcae094f12fb21252d480bb024a2ad29349/.agents/traits), except for Synza's [use-decoded-values](traits/use-decoded-values.md), [prefer-direct-results](traits/prefer-direct-results.md), and [keep-signatures-precise](traits/keep-signatures-precise.md). Keep upstream files unchanged. Review diffs before updating the source commit.

Apply each trait to its stated subject. Examples illustrate the rule; they do not require new dependencies or architecture. [Lat](../lat.md/lat.md) and [project instructions](../AGENTS.md) take precedence.

- Synza accepts exhaustive TypeScript switches for closed unions.
- Preserve public error contracts. Distinguish failure reasons when callers need different responses. Keep absence, access failure and uncertain outcomes distinct.
- When defaults affect inference, compare inferred results with runtime behavior for omitted, explicitly `undefined` and conditional inputs where allowed.
- Prefer native Schema checks over equivalent guards. Keep each rule where the required facts are available. Avoid repeating checks on the same validated values.
- Review shared guarantees across affected paths, not only changed lines. Verify that reuse preserves each operation's contract.
- Confirm findings against repository evidence. Check related paths for the same defect before recommending corrections.
