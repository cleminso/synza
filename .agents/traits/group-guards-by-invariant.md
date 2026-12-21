---
name: group-guards-by-invariant
subject: Guard clauses that check several facts.
requirement: Group checks that establish one invariant. Separate
  independent decisions. Remove checks already established unless
  the facts can change or cross a trust boundary. Preserve type
  narrowing and meaningful failures.
purpose: A reader should understand why execution stops and which
  facts make it safe to continue.
---
