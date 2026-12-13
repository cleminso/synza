---
name: use-decoded-values
subject: Domain decisions and results built from decoded input.
requirement: Use the decoded values for subsequent checks and construction. Do not read the same fields again from mutable input.
purpose: A getter can return a different value on each read. Decoding can also transform values or supply defaults.
---

Use `{ ...validateAllowance(terms), ...value }`. Spreading `terms` after validation can omit inherited getters or read a different limit.
