---
name: organize-by-business-responsibility
subject: Placement of operations, policies, types, and errors in modules.
requirement: Group code by the business decision it owns, not by syntax.
  Keep types and errors beside their operation unless separate ownership
  or dependency constraints justify another module.
purpose: Let a developer find the rule to change from the business question.
---

For example, `api/destinations.ts` decides which return URLs the host permits.
`purchase/operations.ts` decides when a Purchase requires Checkout destinations.
Share the approval rule without moving the purchase decision into it.

Use the owner of the rule even when several operations report the same error.
For example, `purchase/terms.ts` owns `InvalidPurchase`. Reads and acceptance
use that error without a separate error module.
