# Allowance implementation

Complete access checks and usage accounting. Subscription activation supplies eligibility facts; this scope does not decide payment acceptance.

- [ ] [ready] Implement the agreed Allowance capability.
  - Next action: make direct check/report accept native generated tables.
  - Steps:
    - [x] Implement Boolean and metered evaluation, exact arithmetic, quantity validation, and consumption ordering.
    - [x] Implement lazy renewal, boundary reconciliation, and Fresh/Continue accounting without rewriting accepted deductions.
    - [x] Implement non-reserving checks and atomic full-or-zero reports, with distinct validation errors and business refusals.
    - [x] Implement lasting report identity, normalized intent, conflicts, and replay before current allowance evaluation.
    - [ ] Connect the shared operations to [Billing API](billingApi.md); preserve one authority-acceptance path.
      - Direct `(db, tables, input)` exports exist on both server surfaces. Configured instance wiring remains with [Setup](setup.md) and Billing API.
      - [ ] [ready] Correct native generated-handle types for direct check/report.
        - Complete when: both surfaces accept generated host tables without casts.
        - Evidence: native generated handles fail assignment at the Entitlement `include` query because the operation types omit required native metadata.
    - [ ] Verify competing consumption, invalid-target correction, retained refusals, historical replay, renewal/replacement ordering, confirmed conflicts, uncertain acceptance, quantity bounds, and actual query work.
      - Local and clean-reopen evidence is below. Physical candidate growth is observed; remote acceptance and production query bounds remain unverified.
  - Complete when: authorized callers can check and report through both server surfaces, and the owning reporting scenarios pass with explicit evidence.

Owners: [Allowances](../lat.md/domain/allowances.md), [Reporting scenarios](../lat.md/journeys/reportUsage.md#reporting-scenarios), [Storage acceptance and evaluation](../lat.md/architecture/storage.md), [Query validation](../lat.md/architecture/schema.md#accounting-query-validation).

Dependencies: [Catalog](catalog.md) terms, [Customers](customers.md), and [Subscriptions](subscriptions.md) eligibility facts. These are integration prerequisites, not reasons to block accounting implementation.

Decision: [unknown-Feature checks](../lat.md/domain/allowances.md#check-eligibility) return `INVALID_INPUT`.

Implementation: [accounting decisions](../packages/synza/src/allowances/accounting.ts), [Jazz evaluation](../packages/synza/src/allowances/evaluation.ts), [storage types](../packages/synza/src/allowances/allowance.storage.ts), [assignment reconciliation](../packages/synza/src/allowances/reconcileAssignmentAllowances.ts), [check](../packages/synza/src/allowances/check.query.ts), and [report](../packages/synza/src/allowances/report.command.ts). Reconciliation reads already-verified assignment facts in the caller's transaction. It does not verify payment or accept that transaction.

Read validation preserves generated storage definitions. Malformed accounting evidence returns `INTERNAL_ERROR`. Customer reentry preserves existing periods and history.

Recorded verification uses disposable probes, not a retained regression suite:

- Compiler, Effect diagnostics, lint, and Lat: `pnpm check` passes.
- Native memory/SQLite probes cover input validation, payload/schema compatibility, Clock timestamps, input snapshots, Customer reentry, renewal, Continue, rollback, and counter exhaustion. Lost-confirmation replay preserves deductions and the Customer counter. Refactor comparisons did not repeat concurrency or reopen checks.
- Pure probes cover signed64 sequence-counter exhaustion and clamped UTC calendar boundaries.
- Native Jazz memory probes cover eligibility, Boolean access, ordered deductions, competing reports, replay, refusals, removal, and exact combined balances above signed64.
- Accounting probes cover Continue chains, coverage gaps and catch-up, ended-assignment repair, Fresh reentry, shared-boundary ownership, and preserved consumption and deductions. Same-sequence renewal repair grants once without refilling an exhausted inherited period. Injected failures preserve receipts and affected state after rollback.
- Native SQLite clean close/reopen checks preserve identity, receipts, exact balances, conflicts, and replay on both direct surfaces.

Evaluation reconciles assigned Subscription roots; Continue reads its exact Subscription/Feature source. Explicit ended-assignment repair remains supported. Customer/Feature, Subscription/Feature, and Customer/attempt plans use composite indexes. With 1 or 100 unrelated ended allocations, required includes return one assigned root, but physical root statements return 2 and 101 candidates. Snapshot reconstruction and temporary sorting remain. Result exclusion does not bound physical historical work.

Limits: clock, provider, acceptance faults, and verified assignment facts use named doubles; catalog facts are seeded. SQLite checks use one process and clean shutdown. Crash recovery, remote transport loss, competing processes, verified paid activation, and configured lifecycle integration remain unverified. Fixtures use the installed Jazz schema loader; no generated host app was verified.

E2E direction: after the main modules exist, agree on retained journeys through configured server methods with native Jazz, SQLite restart, and verified Subscription transitions. Retained tests and fixtures require approval.
