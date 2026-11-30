# Allowance implementation

Complete access checks and usage accounting. Subscription activation supplies eligibility facts; this scope does not decide payment acceptance.

- [ ] [ready] Implement the agreed Allowance capability.
  - Next action: complete Synza acceptance checks and query-bound verification.
  - Steps:
    - [x] Implement Boolean and metered evaluation, exact arithmetic, quantity validation, and consumption ordering.
    - [x] Implement [renewal and Fresh/Continue accounting](../lat.md/domain/allowances.md#renewal-boundaries) using [current-period state](../lat.md/architecture/schema.md#representation-status).
    - [x] Implement non-reserving checks and atomic full-or-zero reports, with distinct validation errors and business refusals.
    - [x] Implement lasting [report identity and replay](../lat.md/domain/allowances.md#report-identity-and-replay) and [decision-time handling](../lat.md/domain/allowances.md#report-decision-time).
    - [x] [done] Connect shared checks and reports to both configured server surfaces; preserve one authority-acceptance path.
      - [Setup](setup.md) owns initialization. The [configured-host check](../packages/cli/test/integration.test.ts) covers explicit Free publication, default allocation, reporting replay, and preserved consumption after Customer reentry.
      - [x] [done] Accept native generated tables on both direct surfaces.
        - Evidence: [consumer calls](../packages/synza/typetest/generatedTables.types.ts) compile without casts. [Type checks](../packages/synza/typetest/allowanceTables.types.ts) cover setup, structural builders, and incompatible query rejection.
    - [ ] [ready] Complete Synza verification of [Allowance safety](../lat.md/domain/allowances.md#safety-requirements), [decision time](../lat.md/domain/allowances.md#report-decision-time), and [query bounds](../lat.md/architecture/schema.md#accounting-query-validation).
      - Evidence: [pure accounting checks](../packages/synza/test/entitlement/accounting.test.ts), [native report checks](../packages/synza/test/entitlement/report.test.ts), [Customer queries](../packages/synza/test/customer/query.test.ts), and the [configured host](../packages/cli/test/integration.test.ts).
      - Complete when: native checks verify competing consumption, invalid-target correction, accepted replay and refusals, renewal/Continue ordering, confirmed-conflict retries, uncertain acceptance, exact quantities, clean reopen, and actual query work.
      - Remaining coverage: native first-attempt clock regression and initialized Continue chains.
      - Limits: pure checks and compiler validation do not establish native acceptance, rollback, or restart. Native verification remains incomplete.
  - Complete when: authorized callers can check and report through both server surfaces, and the owning reporting scenarios pass with explicit evidence.

Owners: [Allowances](../lat.md/domain/allowances.md), [Reporting scenarios](../lat.md/journeys/reportUsage.md#reporting-scenarios), [Storage acceptance and evaluation](../lat.md/architecture/storage.md), [Query validation](../lat.md/architecture/schema.md#accounting-query-validation).

Dependencies: [Catalog](catalog.md) terms, [Customers](customers.md), and [Subscriptions](subscriptions.md) eligibility facts. These are integration prerequisites, not reasons to block accounting implementation.

Decision: [unknown-Feature checks](../lat.md/domain/allowances.md#check-eligibility) return `INVALID_INPUT`.

Implementation: [accounting decisions](../packages/synza/src/entitlement/accounting.model.ts), [Jazz evaluation and assignment reconciliation](../packages/synza/src/entitlement/entitlement.storage.ts), [storage types](../packages/synza/src/entitlement/entitlement.tables.ts), and [check and report](../packages/synza/src/entitlement/entitlement.service.ts). Reconciliation reads already-verified assignment facts in the caller's transaction. It does not verify payment or accept that transaction.

Read validation preserves generated storage definitions. Malformed retained accounting state returns `INTERNAL_ERROR`. Customer reentry preserves existing periods, consumption state, and replay evidence.

Retained [report checks](../packages/synza/test/entitlement/report.test.ts) cover normalized replay, unchanged accounting on intent conflicts, competing consumption, and clean SQLite reopen. They use native Jazz and generated tables.

Disposable probe evidence is not retained regression coverage:

- Native memory/SQLite probes cover input validation, payload/schema compatibility, Clock timestamps, input snapshots, Customer reentry, renewal, Continue, rollback, and counter exhaustion. Lost-confirmation replay preserves deductions and the Customer counter.
- Pure probes cover signed64 sequence-counter exhaustion and clamped UTC calendar boundaries.
- Native Jazz memory probes cover eligibility, Boolean access, ordered deductions, competing reports, replay, refusals, removal, and exact combined balances above signed64.
- Accounting probes cover Continue chains, coverage gaps and catch-up, ended-assignment repair, Fresh reentry, shared-boundary ownership, and preserved consumption and deductions. Same-sequence renewal repair grants once without refilling an exhausted inherited period. Injected failures preserve receipts and affected state after rollback.
- Native SQLite clean close/reopen checks preserve identity, receipts, exact balances, conflicts, and replay on both direct surfaces.

Evaluation reconciles assigned Subscription roots; Continue reads its exact Subscription/Feature source. Explicit ended-assignment repair remains supported. Customer/Feature, Subscription/Feature, and Customer/attempt plans use composite indexes. With 1 or 100 unrelated ended allocations, required includes return one assigned root, but physical root statements return 2 and 101 candidates. Snapshot reconstruction and temporary sorting remain. Result exclusion does not bound physical historical work.

Limits: retained accounting checks use a NOOP Customer provider for Free defaults. Configured Free execution uses native memory and a Stripe transport double. Probes use named clock, provider, acceptance-fault, and assignment-evidence doubles and seeded catalog facts. SQLite checks use one process and clean shutdown. Crash recovery, remote transport loss, competing processes, and verified paid configured activation remain unverified.

E2E direction: after the main modules exist, agree on journeys through configured server methods with native Jazz, SQLite restart, and verified Subscription transitions. Local checks and live-provider e2e remain separate under [Testing](../AGENTS.md#testing).
