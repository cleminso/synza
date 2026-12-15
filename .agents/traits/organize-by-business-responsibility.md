---
name: organize-by-business-responsibility
subject: Placement of operations, policies, types, and errors in modules.
requirement: Group code by the business decision it owns, not by syntax.
  Keep types and errors beside their operation unless separate ownership
  or dependency constraints justify another module.
purpose: Let a developer find the rule to change from the business question.
---

For example, `api/destinations.ts` decides which return URLs the host permits.
`purchase/operations.ts` decides when a purchase requires both Checkout URLs.
Share the approval rule without moving the purchase decision into it.

`purchase/errors.ts` groups recovery information used across purchase operations.
That does not mean every domain needs an `errors.ts` file.
