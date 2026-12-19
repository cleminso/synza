# Storage

Jazz stores authoritative billing state. Management mode assigns schema and resource ownership; store choice determines where data lives.

See [[runtime]] for configuration and lifecycle, [[deployment]] for hosting, and [[data-model]] for records and relationships.

## Table of contents

Separate resource management, store choice, and authority acceptance from billing rules.

- [Storage modes](#storage-modes)
- [Resource ownership and Effect bridges](#resource-ownership-and-effect-bridges)
- [Database sharing and connections](#database-sharing-and-connections)
  - [Sharing examples](#sharing-examples)
- [Store options](#store-options)
- [Backup and restore](#backup-and-restore)
- [Billing state](#billing-state)
- [Jazz transaction acceptance](#jazz-transaction-acceptance)
- [Acceptance composition](#acceptance-composition)
- [Operation acceptance owners](#operation-acceptance-owners)
- [Activity acceptance](#activity-acceptance)
  - [Current state and activity](#current-state-and-activity)
- [Exact quantity representation](#exact-quantity-representation)
- [Quantity bounds and verification](#quantity-bounds-and-verification)
- [Accounting query constraints](#accounting-query-constraints)

## Storage modes

The mode identifies who manages the Jazz instance. It does not change data ownership, store placement, or the billing method contract.

| Concern               | Host-managed Jazz                                                                                           | Synza-managed Jazz                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Instance              | Host supplies its existing Jazz instance.                                                                   | Host supplies inline storage options. Synza creates the Jazz instance.            |
| Schema and migrations | Host supplies the complete generated app and owns its whole-app migration history.                          | Synza supplies its complete generated billing app and owns its migration history. |
| Permissions           | Host composes generated billing deny rules with its app permissions, preserving server-only billing access. | Synza manages server-only billing permissions.                                    |
| Startup and cleanup   | Host manages the instance lifecycle. Synza does not close it.                                               | Synza initializes and closes the resources it creates.                            |

Both modes keep billing database access server-side. Billing HTTP commands do not require mounting Jazz's browser transport. [[authorization#Native data access]] owns direct-query denials and host exposure of server results.

See [[cli#Setup paths]] for generation and migrations.

## Resource ownership and Effect bridges

Use a non-owning Effect bridge when Synza manages shutdown. The bridge must not close host-managed Jazz or close a managed instance twice.

If native close fails, report a safe diagnostic and fail scope cleanup. Preserve the original failure under [[runtime#Runtime lifetime]].

Pinned Jazz [database bridge](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/jazz.ts) and [backend bridge](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/jazz-backend.ts) sources explain non-owning adaptation. Check installed API compatibility before using these interfaces; source evidence is not Synza runtime verification.

## Database sharing and connections

Use host-managed Jazz to share the application's database. Either mode can use a separate billing database.

- A shared app needs one complete schema, permission set, and migration history under [[cli#Setup paths]].
- Synza-managed Jazz requires a dedicated store for Synza's complete billing app. Never point it at a store used by a separate host instance.
- Select the intended store and environment. Do not require a universal caller-supplied `appId`: embedded stores manage their identity; remote configuration identifies an existing core.
- Separate processes reach the same authority through supported Jazz connections. They do not share one JavaScript instance or independently open the same SQLite directory.
- A second publishing backend must use the same complete app and migration history.
- Sharing a database does not automatically place host application work and Synza operations in one transaction.

Jazz can reuse and reconfigure an existing instance. Reject known duplicate acquisitions before calling `createJazz`. If close fails, keep the target protected until release is confirmed. Memory configurations create independent stores.

Process-local protection cannot detect every alias, separately created host Jazz, or other processes. The host must isolate managed targets.

### Sharing examples

These server-side examples distinguish database sharing from Jazz lifecycle responsibility. They do not select store placement or establish verified runtime support.

**Host-managed, shared database:** the host creates and closes the supplied Jazz instance.

```text
Host application + Synza
          ↓
Host-managed Jazz instance
          ↓
Shared database
├── Application tables
└── Billing tables
```

**Host-managed, separate billing database:** the host creates and closes the supplied billing Jazz instance.

```text
Host application → Application database
Synza → Host-managed Jazz instance → Separate billing database
```

**Synza-managed, separate billing database:** Synza creates and closes its billing Jazz instance.

```text
Host application → Application database
Synza → Synza-managed Jazz instance → Separate billing database
```

The separate billing databases contain billing tables, not the host application's tables. A separate database does not imply a separate service or process.

## Store options

Synza maps the host's [[runtime#Integration configuration and lifecycle#Store examples|inline configuration]] to a native Jazz store. Jazz factories are internal to Synza-managed storage.

| `storage.type` | Internal Jazz call                                                              | Constraint                                                            |
| -------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `sqlite`       | `sqlite({ path, blobs: "sqlite" })`                                             | Keep large values in SQLite. Only one process can open the directory. |
| `memory`       | `memory()`                                                                      | Each store has its own temporary data and identity.                   |
| `remote`       | `remote({ url, appId, secret })` or `remote({ url, appId, backendCredential })` | Pass the selected credential to Jazz.                                 |

Reuse native Jazz option types and validation. Synza supplies the SQLite default and manages the [[runtime#Runtime lifetime|instance lifetime]]. Loading configuration does not open storage.

SQLite and Memory run the core in the backend process and require a native runtime. Placement does not change [[storage#Jazz transaction acceptance|transaction acceptance]].

The host provides the remote core, credentials, and network access. Synza closes its connection, not the remote service. A store alone does not establish [[deployment|execution support]].

## Backup and restore

The [[deployment#Backup responsibility|host]] backs up the complete store. Synza provides no backup or clone API.

Follow [Jazz's backup and restore requirements](https://jazz.tools/docs/operating/backups-and-upgrades). Use a consistent copy of the complete SQLite store. Isolate store identity and blobs for independent copies. Memory has no durable backup guarantee.

Storage isolation does not isolate copied billing work or provider references. Do not activate copied unfinished work with production provider credentials outside a controlled recovery procedure.

Production restore support requires a verified recovery procedure before [[runtime#Runtime lifetime|billing traffic]]. Provider reconciliation cannot reconstruct lost [[entitlement#Report access or usage|consumption state]].

## Billing state

Synza retains catalog terms, Customers, selections, Purchases, provider references, accepted assignments, Entitlements, and selected activity.

Core assignments and Entitlements also exist for Free Plans without a provider subscription. Provider-specific records do not replace core access or accounting authority.

Derive tables, fields, relationships, and indexes from required reads, writes, and acceptance guarantees. Table layout does not redefine business policy. Draft schemas do not authorize migrations or changes to stored state.

## Jazz transaction acceptance

Wait for the Jazz authority to accept a transaction before reporting success.

- Use Jazz `db.serializableTransaction(...)` for billing invariants. `db.transaction(...)` is mergeable; waiting for it does not make its reads serializable.
- Read and write the invariant's facts through the transaction handle. Jazz validates its recorded reads and writes at the authority.
- With Jazz's Promise API, await the serializable result's `.wait()` without a durability tier. The Effect `serializableTransaction` helper already waits. Neither surface accepts pending local writes as final.

Jazz runs the callback once. Synza handles the result as follows:

| Result                                                       | Action                                                                                                                     |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Accepted                                                     | Return the accepted outcome.                                                                                               |
| Confirmed `serialization_conflict` or `transaction_conflict` | Retry only the database work. Read fresh facts and evaluate the decision again. Do not repeat provider calls or host work. |
| Other rejection                                              | Propagate the failure. Do not retry.                                                                                       |
| Timeout or unknown outcome                                   | Follow the operation's recovery rules. A timeout neither cancels the transaction nor proves rejection.                     |

Check the rejection code on `PersistedWriteRejectedError` (Promise) or `JazzWriteRejected` (Effect). A conflict alone is not a business refusal. Store opening follows [[runtime#Runtime lifetime]], not transaction retry rules.

Authority acceptance concerns the selected authority, not a replication quorum. A memory authority can accept writes without providing durable production storage.

[[boundaries#Execution layers]] requires the Promise wrapper to await the same operation without a second transaction. [[allowance#Uncertain acceptance]] forbids automatic report resubmission after uncertain acceptance.

Evidence: Jazz's [Promise transaction helper](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/runtime/db.ts), [serializable result waiting](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/runtime/client.ts), and [Effect transaction helper](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/jazz.ts) distinguish these mechanisms. They do not establish verified Synza transaction composition.

The [Better Auth adapter](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/better-auth-adapter/index.ts) retries only those confirmed conflict codes. Its mutation helper synchronizes relevant reads with the core before each attempt, repeats decision reads inside the transaction, and awaits `.wait()`. This is source evidence, not a tested Synza retry implementation.

## Acceptance composition

Core completion stages the complete core billing change in its supplied transaction. Staged values are not accepted outcomes until the authority confirms the enclosing transaction.

For provider-led completion, the adapter can own the enclosing transaction:

1. Recheck native Customer identity, provider ownership, current source and target, and relevant state.
2. For notification processing, recheck receipt identity and status before staging core or financial effects.
3. Call core completion with normalized action-specific evidence.
4. Stage applicable provider facts using the core result.
5. Preserve required activity records with the related business change.
6. For notification processing, stage receipt completion in the same transaction.

Core rereads Customer identity, source/successor identity, occupancy, timing, and eligibility. It stages related assignment, end, and allowance changes together. The adapter does not reconstruct core billing policy from separate writes.

Transaction-local contributions open no hidden transaction and call no provider. Prepare external evidence outside conflict retries. Reacquire stale evidence when required; rerunning database code does not make an old provider observation fresh.

No local transaction spans Stripe work. Commands and notifications can share verification and acceptance without sharing permission to initiate provider mutations. [[webhookProcessing#Receipt and effect acceptance]] owns atomic receipt completion; unknown acceptance does not authorize recording failure.

## Operation acceptance owners

Workflow topics define atomic groups and continuation. The following safeguards apply without selecting a new representation.

| Operation              | Required boundary and owner                                                                                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save                   | [[customerLifecycle#Save acceptance]] accepts uniqueness, profile, defaults, assignments, and allocations together. Ordinary indexes alone do not prove uniqueness.                                                              |
| Delete                 | [[customerLifecycle#Delete acceptance]] confirms provider cleanup, then atomically deletes local operational records. Logical deletion proves no physical purge from history or backups.                                         |
| Publication            | [[catalogPublication#Acceptance boundaries]] separates terms, mappings, and readiness without a transaction across Stripe.                                                                                                       |
| Selection              | Check eligibility and occupancy under [[subscription#New subscriptions#Plan selection]]. Confirm pre-dispatch acceptance under [[subscription#Pending payments and unknown outcomes]]. No durable admission journal is required. |
| Purchase | [[purchase#Buy a Plan]] owns intent identity. [[purchase#Accept payment]] owns payment attribution and atomic fulfillment. |
| Selection completion   | Recheck eligibility and conflicts; accept related assignment, end, allowance, and required activity together. [[subscription#Replace a scheduled change#Scheduled activation]] owns delayed activation.                          |
| Consume and Reset      | [[allowance]] validates eligibility and effective current-period balances when accepting full-or-zero deductions.                                                                                                                |
| Provider notifications | [[webhookProcessing]] accepts receipt checks, related local effects, and receipt completion atomically; conditional failures have their own acceptance boundaries.                                      |

Concurrent local selections must not both accept an exclusive slot. Check current assignments and confirmed future intent under [[subscription]]. Local uniqueness alone does not enforce [[subscription#Pending payments and unknown outcomes|single payment initiation for concurrent Start calls]].

Provider-free selection accepts related assignment and accounting changes together. Scheduling records confirmed future intent without early target access or source end. Schedule replacement releases the provider-owned schedule before the new Change; failure does not restore it.

Uncertain Save must confirm the original native/public identity, profile, and attempted default identities before reporting success. It cannot switch Customer identity to retry.

## Activity acceptance

Preserve required [[activity#Activity records|activity records]] with the authoritative acceptance of each selected local billing change.

- Accept related billing changes and required activity together. Confirm authority acceptance before claiming local success.
- Reentry and duplicate notifications must not create duplicate records for one occurrence.
- If required activity cannot be preserved, do not claim successful local acceptance. Remote Stripe effects remain a separate boundary.
- Reuse authoritative facts when they preserve the selected record's meaning within its retention scope.
- Keep processing failures under [[webhookProcessing#Failure and continuation]]. Unknown acceptance must not become a failed activity entry.
- Dashboard reads, metric calculation, callbacks, and external log delivery are not billing-acceptance prerequisites.
- Customer deletion follows [[customerLifecycle#Delete acceptance]]. Activity retention follows [[activity#Retention and deletion]].

[[activity#Activity kinds]] owns selected occurrences and invoice-attention capture. [[webhookProcessing#Failure and continuation]] owns conditional receipt failure and diagnostic capture.

Record activity in the billing transaction, not through [[webhook#Handler delivery|host handlers]].

### Current state and activity

Current tables remain billing authority. Receipts coordinate mutable processing. Activity records preserve selected occurrences; they do not drive billing through replay.

One operator view can read these sources without combining their storage or guarantees.

[[activity#Activity records]] owns retained occurrence history. No complete state snapshots or separate reporting database are required.

## Exact quantity representation

Use native JavaScript `bigint` for exact internal integer accounting. Numeric inputs must be validated before conversion.

[[entitlement#Check Feature access]] owns positive safe-integer input validation. Check positivity and safe range before conversion. Fractional metering remains excluded; this contract selects no decimal API.

[[packages/synza/src/jazz/billing.schema.ts#billingTables|The billing schema]] and [[packages/stripe/src/jazz/stripe.schema.ts#stripeTables|the Stripe schema]] define native quantity fields. Embedded JSON quantities use decimal strings, converted directly to `bigint`, never through `number`. Exact conversion belongs at accounting read/write boundaries; no reusable codec API is selected.

Direct server [[entitlement#Results and failures|check/report results]] also use native `bigint`. Keep allocation amounts separate and derive combined totals with exact arithmetic. Totals need not fit one persisted field. Convert to `number` only after checking the safe-integer range. [Accounting query constraints](#accounting-query-constraints) apply.

Do not silently round, clamp, truncate, or limit allowance to fit storage. Boundary encoding must preserve exact quantities under its interface contract.

## Quantity bounds and verification

Separate amounts avoid combined-total overflow. Native field bounds, accounting conservation, and storage growth remain separate concerns.

- Verify that accepted deductions and remaining units agree with the applicable allocation limits and current-period consumption.
- Reconciliation must not duplicate grants or consumption. [[subscription#Change a Plan#Replacement allowances|Fresh replacement]] creates target accounting without inheriting source totals; same-assignment restoration preserves current-period consumption.
- Verify exact totals across repeated renewal or restoration using the quantity fields defined in the schemas above.

## Accounting query constraints

Exact accounting does not prove bounded query work. Select and verify query strategies separately from numeric representation.

Preserve [[allowance#Allocation ordering|allocation ordering]] and reset boundaries. Do not load unrelated history or limit allowance to meet a storage constraint.

Review generated indexes and supported query plans against required filters and ordering. A returned batch limit does not bound sorting or history reconstruction. Apply this review to provider lookups as well. This contract selects no numeric performance target and claims no verified query cost.
