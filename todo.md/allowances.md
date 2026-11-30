# Allowance implementation

Complete access checks and usage accounting. Subscription activation supplies eligibility facts; this scope does not decide payment acceptance.

- [ ] [ready] Implement the agreed Allowance capability.
  - Next action: resolve native allowance transaction conflicts, then verify remaining acceptance and query bounds.
  - Steps:
    - [ ] [ready] Resolve native allowance evaluation returning `transaction_conflict` without competing usage.
      - Evidence: baseline `e8adac6b5c6cb897a0505bef33a4cdf35e2c8e5b` reproduces the failure in [report checks](../packages/synza/test/entitlement/report.test.ts) and the [configured host](../packages/cli/test/integration.test.ts).
      - Next action: investigate the ended-Subscription include query in [allowance storage](../packages/synza/src/entitlement/entitlement.storage.ts). Direct transactional reads remove the failure in a disposable probe; the underlying query cause is not confirmed.
      - Complete when: the existing report and configured-host checks pass without sleeps, weakened assertions, or changed allowance rules.
    - [x] Implement Boolean and metered evaluation, exact arithmetic, quantity validation, and consumption ordering.
    - [x] Implement lazy renewal, boundary reconciliation, and Fresh/Continue accounting without rewriting accepted deductions.
    - [x] Implement non-reserving checks and atomic full-or-zero reports, with distinct validation errors and business refusals.
    - [x] Implement lasting report identity, normalized intent, conflicts, and replay before current allowance evaluation.
    - [x] [done] Connect shared checks and reports to both configured server surfaces; preserve one authority-acceptance path.
      - [Setup](setup.md) owns initialization. The [configured-host check](../packages/cli/test/integration.test.ts) covers explicit Free publication, default allocation, reporting replay, and preserved consumption after Customer reentry.
      - [x] [done] Accept native generated tables on both direct surfaces.
        - Evidence: [consumer calls](../packages/synza/typetest/generatedTables.types.ts) compile without casts. [Type checks](../packages/synza/typetest/allowanceTables.types.ts) cover setup, structural builders, and incompatible query rejection.
    - [ ] Verify competing consumption, invalid-target correction, retained refusals, historical replay, renewal/replacement ordering, confirmed conflicts, uncertain acceptance, quantity bounds, and actual query work.
      - Local and clean-reopen evidence is below. Physical candidate growth is observed; remote acceptance and production query bounds remain unverified.
      - [x] [done] Preserve the original [report decision instant](../lat.md/domain/allowances.md#report-decision-time) across confirmed-conflict retries.
        - Outcome: [report](../packages/synza/src/entitlement/entitlement.service.ts) lazily retains time per execution, not transaction facts. A competing renewal beyond that instant returns `CONFLICT` without consuming the later allocation.
        - Evidence: [regression checks](../packages/synza/test/entitlement/report.test.ts) cover success/refusal across renewal, preserved deductions, replay, and fresh time when reexecuting after rollback.
        - Limits: native Jazz memory with competing committed renewal, injected rejection, and controlled Clock; not separate-process contention or remote acceptance.
  - Complete when: authorized callers can check and report through both server surfaces, and the owning reporting scenarios pass with explicit evidence.

Owners: [Allowances](../lat.md/domain/allowances.md), [Reporting scenarios](../lat.md/journeys/reportUsage.md#reporting-scenarios), [Storage acceptance and evaluation](../lat.md/architecture/storage.md), [Query validation](../lat.md/architecture/schema.md#accounting-query-validation).

Dependencies: [Catalog](catalog.md) terms, [Customers](customers.md), and [Subscriptions](subscriptions.md) eligibility facts. These are integration prerequisites, not reasons to block accounting implementation.

Decision: [unknown-Feature checks](../lat.md/domain/allowances.md#check-eligibility) return `INVALID_INPUT`.

Implementation: [accounting decisions](../packages/synza/src/entitlement/accounting.model.ts), [Jazz evaluation and assignment reconciliation](../packages/synza/src/entitlement/entitlement.storage.ts), [storage types](../packages/synza/src/entitlement/entitlement.tables.ts), and [check and report](../packages/synza/src/entitlement/entitlement.service.ts). Reconciliation reads already-verified assignment facts in the caller's transaction. It does not verify payment or accept that transaction.

Read validation preserves generated storage definitions. Malformed accounting evidence returns `INTERNAL_ERROR`. Customer reentry preserves existing periods and history.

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
