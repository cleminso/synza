# Storage

Jazz stores authoritative billing state. Management mode assigns schema and resource ownership; store choice determines where data lives.

[[setup|Setup]] owns configuration and lifecycle. [[deployment|Deployment]] owns execution placement; [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns billing recovery.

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
- [Customer identifiers](#customer-identifiers)
- [Purchase admission](#purchase-admission)
- [Customer setup acceptance](#customer-setup-acceptance)
- [Customer removal acceptance](#customer-removal-acceptance)
- [Report acceptance](#report-acceptance)
- [Allowance evaluation](#allowance-evaluation)
- [Exact quantity representation](#exact-quantity-representation)
- [Quantity bounds and verification](#quantity-bounds-and-verification)
- [Implementation work](#implementation-work)

## Storage modes

The mode identifies who manages the Jazz instance. It does not change data ownership, store placement, or the billing method contract.

| Concern               | Host-managed Jazz                                                                                           | Synza-managed Jazz                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Instance              | Host supplies its existing Jazz instance.                                                                   | Host supplies a Synza storage configuration object; Synza creates the Jazz instance. |
| Schema and migrations | Host supplies the complete generated app and owns its whole-app migration history.                          | Synza supplies its complete generated billing app and owns its migration history.    |
| Permissions           | Host composes generated billing deny rules with its app permissions, preserving server-only billing access. | Synza manages server-only billing permissions.                                       |
| Startup and cleanup   | Host manages the instance lifecycle. Synza does not close it.                                               | Synza initializes and closes the resources it creates.                               |

Both modes keep billing database access server-side. Billing HTTP commands do not require mounting Jazz's browser transport. [[authorization#Native data access|Authorization]] owns direct-query denials and host exposure of server results.

[[setup#Integration configuration and lifecycle|Setup and lifecycle]] owns setup obligations, generation, and lifecycle examples. Use the management terms above instead of “Synza-owned” and “borrowed” as mode names.

## Resource ownership and Effect bridges

Effect bridges must preserve resource ownership and expose cleanup failures.

Use a non-owning bridge when Synza controls cleanup. Preserve both the startup failure and any cleanup failure. A rejected native close produces a safe diagnostic and fails Effect scope cleanup.

Evidence: Jazz's [database bridge](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/jazz.ts) exposes non-owning `fromDb` / `layerDb`; its [backend bridge](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/jazz-backend.ts) exposes non-owning `fromJazz` / `layerJazz`. Owning `layer` finalizers ignore close errors. This distinguishes adapter behavior from Synza's lifecycle requirement.

[[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]] owns admission drainage, shutdown order, and caller responsibility.

## Database sharing and connections

Management, database sharing, and store placement answer separate questions. Their independence does not establish support for every combination.

- The host can use its application database or a separate billing database. A separate database does not require a separate Synza service.
- Host-managed Jazz can be the application's instance or a second instance managed by the host. A shared app needs one complete schema, permission set, and migration history under [[setup#Integration configuration and lifecycle#Host-managed generation|host-managed generation]].
- Synza-managed Jazz requires a dedicated target for Synza's complete billing app. Never point it at a target used by separately created host Jazz. Use host-managed composition for a shared application database.
- Select the intended store and environment. Do not require a universal caller-supplied `appId`: embedded stores manage their identity; remote configuration identifies an existing core.
- Separate processes reach the same authority through supported Jazz connections. They do not share one JavaScript instance or independently open the same SQLite directory.
- A worker can use a trusted backend client through the main Jazz backend. Exact worker connection fields remain unresolved. A second publishing backend must use the coordinated complete app, not an independent billing migration history.
- Sharing a database does not automatically place host application work and Synza operations in one transaction.

Synza closes connections it creates, not supplied host-managed Jazz or a remote core. Calling a creation API does not prove exclusive resource ownership; avoid configurations that reopen or reconfigure the host's store.

Synza rejects known duplicate acquisitions with `CONFLICT`: the same supplied Jazz instance, an absolute resolved SQLite path, or a normalized remote URL and app ID. Managed targets are checked before native creation. Memory configurations create independent targets.

These process-local claims do not detect every alias, separately created host Jazz, or other processes. The host must isolate managed targets. Successful cleanup releases the claim; failed close retains it until process exit.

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

Management mode and store choice are independent. The table records Jazz store capabilities, not verified Synza runtime support.

SQLite is the basic documentation example, not an automatic fallback. [[setup#Integration configuration and lifecycle#Storage and platform configuration|Setup]] defines Synza configuration; [[deployment|Deployment]] defines execution support.

The factory calls below are native Jazz interfaces. Synza-managed hosts use storage configuration objects, not these factory calls.

| Store  | Core placement                       | Requirements                                                                                                                                            | Jazz interface                                                                  |
| ------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| SQLite | Embedded in the backend process      | Supported native runtime, writable durable directory; one process per directory. No host-supplied Jazz credentials.                                     | `sqlite({ path: "./data/billing" })`                                            |
| Memory | Embedded in the backend process      | Supported native runtime; data and app identity are temporary. Use for development, tests, and disposable environments, not durable production billing. | `memory()`                                                                      |
| Remote | Existing separate core               | Core URL, app ID, server-side secret or workload credential provider, network access, and required transport support.                                   | `remote({ url, appId, secret })` or `remote({ url, appId, backendCredential })` |
| Vercel | Vercel Sandbox with persistent Drive | Environment-specific namespace, region, Vercel dependencies, native-module setup, and deployment credentials. Daemon compatibility remains proposed.    | `vercel({ namespace, region: "iad1" })`                                         |

Embedded means the core runs inside the backend process, not that writes bypass sync. A remote core runs separately; Synza closes its connection, not the remote service. An in-memory session can connect to a persistent authority.

Remote configuration connects to an existing core. The host obtains credentials from its core operator or configures Jazz workload trust. Synza does not provision the core or issue its credentials. Existing Jazz Cloud is deprecated for new apps; it is not the basic remote setup.

In supported Vercel Functions, Jazz uses workload OIDC. The host supplies project access and deployment permissions. [[vercelAdapter|Vercel adapter]] records proposed Synza integration.

Jazz may select a local store outside a recognized Vercel deployment. This is Jazz behavior, not a Synza fallback policy. Verify the selected persistent authority before claiming deployment support.

Synza compatibility also depends on its processor lifecycle. A persistent store, including the Vercel adapter, does not provide post-response execution. Browser or native client support does not establish a billing backend target. Do not infer Edge or serverless support from this table.

Evidence: Jazz [backend configuration](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/backend/create-jazz.ts) and [Vercel options](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/backend/vercel-store.ts).

## Backup and restore

[[deployment#Backup responsibility|Deployment]] assigns responsibility. Synza has no implemented backup or clone API.

Follow [Jazz's backup and restore requirements](https://jazz.tools/docs/operating/backups-and-upgrades) for the selected store, including identity and blob isolation for independent copies.

Storage isolation does not isolate copied billing work or provider references. Do not activate copied unfinished work with production provider credentials outside a controlled recovery procedure.

Production restore support requires a verified recovery procedure before [[setup#Integration configuration and lifecycle#Synza lifecycle|startup processing]]. Provider reconciliation cannot reconstruct lost [[allowances#Report identity and replay|usage decisions and consumption state]].

## Billing state

Synza core stores the catalog, Customers, purchase attempts, accepted Plan assignments, Entitlements, and report decisions. [[schema|Schema]] defines the approved representation targets.

Core assignments, Entitlements, and report decisions also exist for Free Plans without a provider subscription. Provider-specific records do not replace core access or accounting authority.

[[schema|Schema]] owns working tables, fields, relationships, indexes, and representation choices. Derive them from the required reads, writes, and acceptance guarantees; do not redefine business rules through table layout.

## Jazz transaction acceptance

A serializable transaction helper returning is not authority acceptance. Synza must confirm acceptance before returning an accepted billing outcome.

- Use Jazz `db.serializableTransaction(...)` for billing invariants. `db.transaction(...)` is mergeable; waiting for it does not make its reads serializable.
- Read and write the invariant's facts through the transaction handle. Jazz validates its recorded reads and writes at the authority.
- When calling Jazz's Promise API directly, await the serializable result's `.wait()` to observe authority acceptance or rejection. Serializable waiting takes no durability-tier argument. Ordinary mergeable write waiting requires an explicit tier and does not establish the same guarantee.
- Jazz's Effect `serializableTransaction` helper already waits for acceptance. Local pending state is not an accepted billing result on either surface.
- Jazz runs the callback once. Synza handles confirmed conflicts by rereading and reevaluating the billing decision before retrying. A transaction conflict is not itself a business refusal.
- Automatically retry only confirmed `serialization_conflict` or `transaction_conflict` rejection. Jazz exposes `PersistedWriteRejectedError` on the Promise surface and `JazzWriteRejected` through its Effect helper. Do not retry every typed rejection. Propagate other errors; Synza's public error encoding remains separate.
- A wait timeout does not cancel the transaction or prove rejection. Retain the same business identity and reconcile an uncertain outcome.
- Do not repeat provider calls or application work merely because a database transaction needs retrying.
- Jazz transport resend deduplication does not replace Synza's lasting [[allowances#Report identity and replay|report decisions and replay evidence]].

Authority acceptance concerns the selected authority, not a replication quorum. A memory authority can accept writes without providing durable production storage.

Synza's [[boundaries#Execution layers|shared Effect implementation]] uses Jazz's Effect serializable transaction helper for acceptance. Synza's Promise wrapper waits for that same operation; it does not open a second transaction. The [billing transaction helper](../../packages/synza/src/jazz/billingTransaction.ts) retries confirmed conflicts at most three times. Provider calls and host notifications stay outside that retry scope.

[[storage#Customer setup acceptance|Setup]] and [[storage#Report acceptance|reporting]] own the required atomic changes. [Legacy storage error classification](../../packages/synza/src/errors/storage.ts) and retained-report reconciliation are implemented. Other operations retain their own recovery boundaries; complete integration verification remains open.

Evidence: Jazz's [Promise transaction helper](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/runtime/db.ts), [serializable result waiting](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/runtime/client.ts), and [Effect transaction helper](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/jazz.ts) distinguish these mechanisms. They do not establish verified Synza transaction composition.

The [Better Auth adapter](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/better-auth-adapter/index.ts) retries only those confirmed conflict codes. Its mutation helper synchronizes relevant reads with the core before each attempt, repeats decision reads inside the transaction, and awaits `.wait()`. This is source evidence, not a tested Synza retry implementation.

## Customer identifiers

Enforce the [[customers#Public Customer ID|public Customer ID]] uniqueness invariant through trusted acceptance.

- Concurrent or repeated creation must not accept distinct Customers with the same public ID within one logical billing store unless the earlier Customer's removal is complete. Pending removal still occupies the ID. [[customers#Removal|Completed removal]] permits later creation; no permanent reservation is selected.
- An ordinary index alone does not enforce uniqueness in the inspected Jazz API. Every creation path must preserve the invariant through trusted acceptance.

[[schema#Core tables#Customer identifiers|Schema]] owns the public-ID and native-row representation. [[authorization|Authorization]] owns data-access boundaries. Identifiers are not credentials.

## Purchase admission

Accept purchase identity, captured terms, and admission together before creating provider billing work.

Resolve an existing request key first under [[purchases#Reentry and replay]].

For new work, read Customer removal state, assignments, and relevant purchases inside the serializable transaction. Include confirmed future purchases, pending replacements, and terminal purchases with unfinished requests or live schedules. Enforce [[subscriptions#Purchase occupancy|logical-Plan occupancy]] across versions, Groups, and keys, alongside Group conflicts. Do not impose an arbitrary row limit.

Core accepts the stable key, source, and exact target together. Derive logical Plan identity from the retained version, including during terminal replay. Do not select a current version on replay. [[billingApi#Return destinations|Return destinations]] owns invocation authorization and frozen Checkout parameters.

Concurrent requests must not both pass an empty-slot check. Wait for Jazz authority acceptance before Checkout or provider subscription creation. On confirmed conflict, reread and reevaluate; uncertain acceptance requires reconciliation under the same operation, not another key.

Completion preserves the admitted identity and rechecks current eligibility and conflicts. Only accepted assignment end and verified operation closure can release occupancy; missing access or provider timeout is insufficient. No transaction spans local admission and provider execution.

Provider-free selection accepts admission, assignment changes, Allowance effects, and outcome atomically.

Scheduling accepts the purchase's boundary and the source's confirmed future-purchase pointer together, without a target assignment or source end. Replacing future intent changes that pointer only after provider confirmation. At boundary activation, recheck pending replacements and accept source end, target assignment, Fresh allowances, outcome, and related provider/receipt effects atomically.

## Customer setup acceptance

Related Customer, profile, and default changes produced by one setup must be accepted atomically in Jazz.

- Setup may share an enclosing billing transaction. It requires no mandatory separate setup transaction or receipt journal.
- Concurrent setup must not accept duplicate Customers or duplicate default assignments.
- Read pending removal through the transaction handle and reject setup under [[customers#Removal|the removal restriction]].
- Confirmed transaction rejection leaves no partial setup writes accepted.
- If acceptance is uncertain, reconcile local state using the same public Customer ID. Do not assume rollback or choose another ID merely to retry.
- Before returning reconciled setup success, confirm Customer row identity, public ID, profile, and removal state. For new defaults, also confirm each attempted assignment ID under the expected Customer and Plan version. Unrelated lifecycle progress does not invalidate this evidence.

The Customer ID identifies a Customer, not a purchase or provider operation. Setup reconciliation does not replace payment-operation replay protection.

## Customer removal acceptance

Order accepted removal intent against concurrent Customer actions. Final deletion follows confirmed provider cleanup; it is not atomic with Stripe.

- Durably accept `removalId` before provider deletion. Admission checks for setup, new reports, purchases, and access must observe it. Previously accepted decisions remain valid; replay follows [[customers#Removal|the retained-record exception]].
- Read removal and operation state inside invariant-preserving transactions. A conflicting transaction must reread it before retrying. Provider completion and notification processing must not reactivate a Customer whose removal was accepted.
- Retain identity, provider associations, operation progress, and required recovery evidence until cleanup is confirmed. Failed or unknown cleanup does not permit final deletion.
- Apply [[stripe#Customer lifecycle#Customer removal|Stripe removal]] to verify provider ownership and resolve unknown Customer creation.
- Obtain the [[provider#Customer removal capability|database-only removal callback]] outside acceptance. Scoped deletion or explicit absence evidence stays in memory; a submitted request does not prove deletion.
- In the final transaction, recheck native Customer identity, `removalId`, association ID, provider Customer ID, account, mode, exclusive ownership, and absence of orphan provider work. Run provider-row deletion and core-row deletion in that same transaction.
- Preserve shared catalog records, shared webhook receipts, and unrelated Customer data. Keep `removalId` and the association until final deletion is accepted. After a crash, authorized reentry repeats scoped idempotent DELETE or GET rather than relying on a durable deletion checkpoint.
- Do not accept an intermediate purchase closure for removal. [[stripeExecution#Customer removal coordination|Removal coordination]] owns receipt-only completion for bound nonterminal notifications.

Use [[storage#Jazz transaction acceptance|authority acceptance]] for both local boundaries. [[customers#Removal|Customers]] owns deletion scope and reuse; [[stripeExecution#Completion and recovery|Stripe execution]] owns remote recovery. Jazz logical deletion does not establish physical purge from replicas, logs, or backups.

## Report acceptance

Accept the report decision, replay protection, and related accounting changes together in Jazz.

Reporting must order correctly against competing reports, renewal, and replacement. Outcomes must correspond to a valid serial business order; do not combine an earlier balance check with incompatible accounting state.

Reports, allowance maintenance, and lifecycle acceptance use serializable predicates and related writes to preserve the required order. Retain predecessor links and cutoffs, not Customer sequence counters or historical report order.

Read Customer removal state with the decision. Reject new reports after accepted removal intent; retained receipts may still replay under [[customers#Removal|removal rules]].

[[allowances#Report decision time|Allowances]] owns decision time, confirmed-conflict reevaluation, uncertain-acceptance limits, and clock/state validity guards.

Confirmed rejection of acceptance leaves no partially accepted decision or deductions. Recovery follows [[allowances#Report decision time|the decision-time contract]]; do not assume rollback or choose another identity. [[allowances#Report identity and replay|Allowances]] owns the lasting evidence and historical replay requirements.

## Allowance evaluation

Evaluate due renewal lazily during current allowance reads and new reports. No scheduled allowance jobs are selected.

Apply [[allowances#Renewal boundaries|domain boundary outcomes]] regardless of maintenance timing. Keep related accepted accounting changes atomic under [[storage#Jazz transaction acceptance|Jazz acceptance]] and [[storage#Report acceptance|report acceptance]].

Implement replacement-acceptance correlation and current-period reconciliation under [[allowances#Renewal boundaries|renewal rules]], including source renewal already processed at a target-owned boundary. [[schema#Representation status#Accounting query validation|Schema]] owns query-cost validation.

Use [[schema#Representation status|native current-period state]] for accounting and retained report decisions for replay. Preserve both across restart under [[allowances#Safety requirements|safety requirements]].

## Exact quantity representation

Use native JavaScript `bigint` for exact internal integer accounting. Numeric inputs must be validated before conversion.

Effect's `BigInt` helpers can support arithmetic, comparisons, and checked conversions. In the inspected Effect reference, `Schema.Int` validates safe-integer numbers; add the domain's positivity checks. These are implementation recommendations, not an installed Synza dependency contract.

If fractional reporting is later approved, Effect's `BigDecimal` is a candidate for exact decimal arithmetic from decimal-string inputs. It does not define the required precision and range policy or recover precision already lost through JavaScript numbers. Fractional support remains deferred.

[[schema#Quantity fields|Schema]] distinguishes native integer fields from embedded decimal strings. Exact conversion belongs at accounting read/write boundaries; no reusable codec API is selected.

Direct server [[billingApi#Allowance results|check/report results]] also use native `bigint`. Combined balances are derived totals and need not fit one persisted field. Keep their arithmetic exact; do not convert them to `number` without checking the safe-integer range.

Keep allocation amounts separate and derive combined totals with `bigint`. A total can exceed one field's range. The [[schema#Representation status|native per-allocation fields]] preserve this distinction without adding tables or a second authoritative balance.

Do not rely on Jazz's database `sum()` for totals that can exceed signed 64-bit. Application-side exact reduction still requires reading the relevant amounts; numeric correctness does not establish bounded query cost. [[schema#Representation status#Accounting query validation|Schema]] owns the unresolved query strategy.

Do not silently round, clamp, truncate, or limit allowance to fit the storage range. Hosts own encoding in their HTTP routes.

## Quantity bounds and verification

Separate amounts avoid combined-total overflow. Native field bounds, accounting conservation, and storage growth remain separate concerns.

- Verify current-period consumption, remaining units, and accepted report quantities against their source allocations or reports.
- Reconciliation must not duplicate grants or consumption. [[allowances#Replacement policies|Fresh replacement]] creates target accounting without inheriting source totals; same-assignment restoration preserves current-period consumption.
- Verify exact totals above signed 64-bit and repeated renewal or restoration. Keep native values within [[schema#Quantity fields|their field range]]. JSON text does not impose that range.
- Allocation separation does not bound period ordinals, retained history, or the cost of calculating totals.

If a period ordinal cannot fit its persisted field, fail atomically with an operational error and preserve existing records. Never wrap or reset the ordinal to fit storage. This defensive range check adds no exhaustion or recovery subsystem and must not become a business refusal.

Evidence: Jazz's [value converter](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/runtime/value-converter.ts) rejects out-of-range native values. Its [aggregate compiler](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/crates/jazz/layers/db/src/compile.rs) uses SQL aggregation; that is not an arbitrary-precision total contract.

## Implementation work

Verify transaction composition, bounded conflict retries, and operation-specific reconciliation under the agreed acceptance rules. Related billing changes must preserve their domain invariants.

Allocation-bound and conservation verification belongs here, not in a hidden aggregate balance cap.

[[schema#Remaining representation work|Billing schema]] owns core representation work; [[stripeSchema#Remaining representation work|Stripe schema]] owns provider fields and lookups. [[setup|Setup and lifecycle]] owns configuration, generation, migrations, and lifecycle obligations. [[billingApi#Interface completion|Billing API]] owns remaining public types and wiring.
