---
name: keep-signatures-precise
subject: TypeScript signatures of changed operations and their affected callers.
requirement: Preserve literal inference and valid result variants. Expose only the failures and readiness requirements reachable for the inputs each operation accepts. Keep implementation details out of public APIs.
purpose: Callers should see what they must supply and which outcomes they must handle.
---

Prefer inference when the signature is precise and readable. Name types when they clarify the contract. Avoid casts, redundant annotations, and runtime operations used only to change type presentation.

Trace each outcome through shared helpers. For example, Free Plan selection must not require paid mappings or expose mapping failures. A selector that also accepts paid Plans must preserve those failures.

**Review prompt:** Audit changed signatures across the complete diff and affected callers. Compare workspace TypeScript Quick Info at imports, calls, and inferred results with the reachable execution paths. Report mismatches, the smallest correction, and any signatures you could not verify.
