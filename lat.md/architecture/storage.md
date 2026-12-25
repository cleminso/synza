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
- [Jazz records and queries](#jazz-records-and-queries)
- [Jazz transaction acceptance](#jazz-transaction-acceptance)
- [Acceptance composition](#acceptance-composition)
- [Operation acceptance owners](#operation-acceptance-owners)
- [Activity acceptance](#activity-acceptance)
  - [Current state and activity](#current-state-and-activity)
- [Exact quantity representation](#exact-quantity-representation)
- [Quantity bounds and verification](#quantity-bounds-and-verification)
- [Accounting query constraints](#accounting-query-constraints)

## Storage modes

The mode identifies who manages the Jazz backend. It does not change data ownership, store placement, or the billing method contract.

| Concern               | Host-managed Jazz                                                                                           | Synza-managed Jazz                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Backend               | The host supplies and closes its backend. | Synza creates and closes the backend using the host's storage options. |
| Schema and migrations | Host supplies the complete generated app and owns its whole-app migration history.                          | Synza supplies its complete generated billing app and owns its migration history. |
| Permissions           | Host composes generated billing deny rules with its app permissions, preserving server-only billing access. | Synza manages server-only billing permissions.                                    |

Both modes keep billing database access server-side. Billing HTTP commands do not require mounting Jazz's browser transport. [[authorization#Native data access]] owns direct-query denials and host exposure of server results.

See [[cli#Setup paths]] for generation and migrations.

## Resource ownership and Effect bridges

Storage checks the generated billing definitions and waits for backend readiness. It opens one billing client per runtime and returns `{ db, app, appId }`.

Core and the provider share the database and complete generated app. They use the same handle within each transaction. The [Effect adapter](https://github.com/garden-co/jazz/blob/e41a5509ad316229f112e1852217985136c9a494/packages/jazz-tools/src/effect/jazz.ts) (`Jazz.fromDb(client.db)`) does not own the client.

On a host-managed backend, Synza closes only its billing client. On a Synza-managed backend, [backend shutdown](https://github.com/garden-co/jazz/blob/e41a5509ad316229f112e1852217985136c9a494/packages/jazz-tools/src/backend/create-jazz.ts#L4423-L4441) drains and closes the clients before releasing the core.

If native close fails, report a safe diagnostic and fail scope cleanup. Preserve the original failure under [[runtime#Runtime lifetime]].

## Database sharing and connections

Use host-managed Jazz to share the application's database. Either mode can use a separate billing database.

- A shared app needs one complete schema, permission set, and migration history under [[cli#Setup paths]].
- Synza-managed Jazz requires a dedicated store for Synza's complete billing app. Never point it at a store used by a separate host backend.
- Select the intended store and environment. Do not require a universal caller-supplied `appId`: embedded stores manage their identity; remote configuration identifies an existing core.
- Separate processes reach the same authority through supported Jazz connections. They do not share one JavaScript instance or independently open the same SQLite directory.
- A second publishing backend must use the same complete app and migration history.
- Sharing a database does not automatically place host application work and Synza operations in one transaction.

Jazz can reuse and reconfigure an existing backend. Reject known duplicate acquisitions before calling `createJazz`. If close fails, keep the target protected until release is confirmed. Memory configurations create independent stores.

Process-local protection cannot detect every alias, separate host backend or other process. The host must isolate managed targets.

### Sharing examples

These server-side examples distinguish database sharing from Jazz lifecycle responsibility. They do not select store placement or establish verified runtime support.

**Host-managed, shared database**

```text
Host application + Synza
          ↓
Host-managed Jazz backend
          ↓
Shared database
├── Application tables
└── Billing tables
```

**Host-managed, separate billing database**

```text
Host application → Application database
Synza → Host-managed Jazz backend → Separate billing database
```

**Synza-managed, separate billing database**

```text
Host application → Application database
Synza → Synza-managed Jazz backend → Separate billing database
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

## Jazz records and queries

Jazz supplies typed records. Choose a query that preserves the evidence the decision needs, including the difference between a missing row and an unresolved relationship.

| Jazz facility | What it supplies | What Synza must still establish |
| --- | --- | --- |
| Generated row type | Declared columns, nullability and enum variants | Which combinations are valid. An interval and count can each be nullable without a partial cycle being valid. |
| JSON column | The declared JSON shape. Plan version `prices` permits general JSON. | Catalog checks the price list and the selected choice before using them as commercial terms. |
| `select` and `include` | The requested fields and relationships. Use `RowOf` to derive the result type. | A forward include can be null. Check a required relationship before relying on it. |
| `where` | A filter on the returned rows | Do not assume the generated TypeScript fields narrow to the filter literals. Narrow only what the consumer needs. |
| `one` | The first match, or no match | A single result does not prove uniqueness. If competing records change the decision, account for them. |

Use `requireIncludes()` only when excluding a source row with an unresolved required relationship is correct. During Plan selection, dropping a Subscription with a missing version could make an occupied position appear vacant. Keep the row and handle the missing version explicitly.

The Effect interface preserves the query result type. `one` represents absence with `Option`; a failed read is not an empty result. Do not turn either a failed read or invalid commercial evidence into permission to create new work.

See [[boundaries#Commercial representations]] for commercial ownership and [[cookbook#Use established values]] for examples.

## Jazz transaction acceptance

Wait for the Jazz authority to accept a transaction before reporting success. The callback produces a proposed result. Resolution of `txId` establishes local commit. Only successful authority confirmation establishes acceptance.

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

Keep the authorized identity outside the retryable callback. On each attempt, read the mutable facts that affect the decision through `tx`. For example, recheck the owner and competing commitments before reservation. Do not select a new target to make a retry succeed.

An interruption while waiting for the verdict does not withdraw a submitted transaction.

Authority acceptance concerns the selected authority, not a replication quorum. A memory authority can accept writes without providing durable production storage.

[[boundaries#Execution layers]] requires the Promise wrapper to await the same operation without a second transaction. [[allowance#Uncertain acceptance]] forbids automatic report resubmission after uncertain acceptance.

The [Jazz Effect transaction helper](https://github.com/garden-co/jazz/blob/e41a5509ad316229f112e1852217985136c9a494/packages/jazz-tools/src/effect/jazz.ts#L306-L346) waits for the authority verdict. [Synza](../../packages/synza/src/jazz/billingTransaction.ts) owns conflict retries. Acceptance does not prove that a different client has observed the write.

## Acceptance composition

Accept each billing change with its related provider facts, accounting and [[storage#Activity acceptance|required activity]]. Staged changes are not accepted until the authority confirms them.

| Risk | Required protection |
| --- | --- |
| Competing selections | Respect [[subscription#New subscriptions#Plan selection]] and [[subscription#Pending payments and unknown outcomes]]. Exclusive occupancy alone does not prevent duplicate charges. |
| Customer deletion, reassignment or new intent | Accept only evidence that still applies to the same owner and agreement. Protect successors and independently verified restrictions. |
| Concurrent observations | Older evidence must not reverse a newer verified outcome, even when verification confirmed an unchanged value. Refresh stale facts if still needed. |
| Duplicate completion | Do not repeat grants, deductions or activity. Notification processing also follows [[webhookProcessing#Receipt and effect acceptance]]. |

Keep provider calls outside local transactions and database retries. A local conflict does not reverse a remote effect. Unknown acceptance does not establish failure.

## Operation acceptance owners

Workflow topics define atomic groups and continuation. The following safeguards apply without selecting a new representation.

| Operation              | Required boundary and owner                                                                                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save | [[customerLifecycle#Save acceptance]] distinguishes atomic creation from existing profile updates. |
| Delete                 | [[customerLifecycle#Delete acceptance]] confirms provider cleanup, then atomically deletes local operational records. Logical deletion proves no physical purge from history or backups.                                         |
| Publication            | [[catalogPublication#Acceptance boundaries]] separates terms, mappings, and readiness without a transaction across Stripe.                                                                                                       |
| Selection              | [[subscription#New subscriptions#Plan selection]] defines commercial terms and occupancy. |
| Purchase | [[purchase#Buy a Plan]] owns intent identity. [[purchase#Accept payment]] owns payment attribution and atomic fulfillment. |
| Selection completion | Recheck eligibility and conflicts. Accept the assignment, allowances and required activity together. Keep at most one confirmed End or paid Change. See [[subscription#Scheduled activation]]. |
| End | Accept the verified cutoff and any explicitly selected Free version together. Use the existing scheduled selection. Do not reserve a default. |
| Verified termination | Accept [the transition to Free or End alone](../domain/subscription.md#cancel-and-move-to-free), grants and required activity together. |
| Consume and Reset      | [[allowance]] validates eligibility and effective current-period balances when accepting full-or-zero deductions.                                                                                                                |
| Provider notifications | [[webhookProcessing#Receipt and effect acceptance]] owns completion and related local effects. |

## Activity acceptance

Preserve required [[activity#Activity records|activity records]] with the authoritative acceptance of each selected local billing change.

- Accept related billing changes and required activity together. Confirm authority acceptance before claiming local success.
- Reentry and duplicate notifications must not create duplicate records for one occurrence.
- If required activity cannot be preserved, do not claim successful local acceptance. Remote Stripe effects remain a separate boundary.
- Reuse authoritative facts when they preserve the selected record's meaning within its retention scope.
- Dashboard reads, metric calculation, callbacks, and external log delivery are not billing-acceptance prerequisites.
- Customer deletion follows [[customerLifecycle#Delete acceptance]]. Activity retention follows [[activity#Retention and deletion]].

[[activity#Activity kinds]] defines which occurrences to capture.

Record activity in the billing transaction, not through [[webhook#Handler delivery|host handlers]]. The selected kinds fit the existing activity table and columns without a universal occurrence key.

Store the recording time in `recordedAt`. Reuse the original native identity fields and immutable Plan-version terms. Use `details` only for correlations or historical facts those references cannot preserve, such as purchased quantity after Customer deletion.

### Current state and activity

Current tables remain billing authority. [[webhookProcessing#Retention and removal|Receipts]] record delivery outcomes and terminal evidence. Activity records preserve selected occurrences; they do not drive billing through replay.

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

Preserve [[allowance#Allocation ordering|allocation ordering]] and reset boundaries. Keep permanently ended allocations out of ordinary accounting reads. Never truncate an allowance to meet a storage constraint.

Review generated indexes and supported query plans against required filters and ordering. A returned batch limit does not bound sorting or history reconstruction. Apply this review to provider lookups as well. This contract selects no numeric performance target and claims no verified query cost.
