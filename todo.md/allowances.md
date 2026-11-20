# Allowance implementation

Complete access checks and usage accounting. Subscription activation supplies eligibility facts; this scope does not decide payment acceptance.

- [ ] [ready] Implement the agreed Allowance capability.
  - Next action: implement exact quantity handling and eligible-allocation evaluation.
  - Steps:
    - [ ] Implement Boolean and metered evaluation, exact arithmetic, quantity validation, and consumption ordering.
    - [ ] Implement lazy renewal, boundary reconciliation, and Fresh/Continue accounting without rewriting accepted deductions.
    - [ ] Implement non-reserving checks and atomic full-or-zero reports, with distinct validation errors and business refusals.
    - [ ] Implement lasting report identity, normalized intent, conflicts, and replay before current allowance evaluation.
    - [ ] Connect the shared operations to [Billing API](billingApi.md); preserve one authority-acceptance path.
    - [ ] Verify competing consumption, invalid-target correction, retained refusals, historical replay, renewal/replacement ordering, confirmed conflicts, uncertain acceptance, quantity bounds, and actual query work.
  - Complete when: authorized callers can check and report through both server surfaces, and the owning reporting scenarios pass with explicit evidence.

Owners: [Allowances](../lat.md/domain/allowances.md), [Reporting scenarios](../lat.md/journeys/reportUsage.md#reporting-scenarios), [Storage acceptance and evaluation](../lat.md/architecture/storage.md), [Query validation](../lat.md/architecture/schema.md#accounting-query-validation).

Dependencies: [Catalog](catalog.md) terms, [Customers](customers.md), and [Subscriptions](subscriptions.md) eligibility facts. These are integration prerequisites, not reasons to block accounting implementation.

Decision: [unknown-Feature check behavior](../lat.md/domain/allowances.md#check-eligibility) remains unresolved. Settle that case before implementing it; known-Feature reporting can proceed.

Evidence: [billing schema](../packages/synza/src/jazz/billing.schema.ts) exists; query and accounting execution are absent. Runtime verification has not run.
