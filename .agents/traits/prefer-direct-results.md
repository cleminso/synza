---
name: prefer-direct-results
subject: Application code that selects a message, default, decision, or result.
requirement: Return the selected value directly or bind it once. Do not initialize a fallback and overwrite it in conditional branches.
applicability: Keep local mutation for accumulation, iteration, or state that must persist across steps. Do not replace clear guards with nested ternaries or Effect combinators solely to avoid mutation.
purpose: Make each outcome visible without tracing assignments or checking which branch runs last.
---

For example, use `if (missing) return "Required field"` followed by `return "Invalid value"`. Keep a running balance when each deduction depends on the previous one.
