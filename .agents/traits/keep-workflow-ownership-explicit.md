---
name: keep-workflow-ownership-explicit
subject: Business operations that coordinate work across modules.
requirement: Show the sequence of decisions and effects in the module that
  owns the operation. Prefer returning facts and calling the next operation
  explicitly. Use callbacks or deferred effects when they enforce a specific
  execution constraint.
purpose: Let a reader see who decides what runs next and when it is safe to run.
---

Stripe returns payment evidence. Core decides how to reconcile it and whether to grant access.
Payment preparation returns a deferred `send` effect so Core can dispatch the
payment only after the preparation transaction commits.
