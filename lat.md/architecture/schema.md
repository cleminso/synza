# Billing schema

This view describes core billing tables, shared encoding, quantities, and representation choices. Working names and incomplete field lists are not an implemented schema. See [[stripeSchema|Stripe schema]] for provider tables.

## Table of contents

Read the governing contracts before selecting fields or indexes.

- [Writing rules](#writing-rules)
- [Representation status](#representation-status)
  - [Embedded JSON encoding](#embedded-json-encoding)
  - [Accounting query validation](#accounting-query-validation)
- [Core tables](#core-tables)
  - [Customer identifiers](#customer-identifiers)
- [Quantity fields](#quantity-fields)
- [Remaining representation work](#remaining-representation-work)

## Writing rules

Describe how accepted billing facts are represented, not new billing behavior.

- Retain fields required by accepted behavior, recovery, or selected reads. Inspection alone does not justify generic timestamps.
- Remove unused fields, ambiguous flags, and duplicate representations of the same responsibility. Keep core facts distinct from provider observations.
- For each table, record its purpose, fields, types, nullability, defaults, and relationships.
- Link uniqueness and write constraints to their governing invariants and acceptance contracts.
- Justify indexes through required queries. Do not infer uniqueness from an ordinary index.
- Mark proposed fields and unresolved choices. Do not fill gaps with assumed defaults.
- Link lifecycle, retention, and migration requirements to their owners instead of repeating them.
- Keep fixed recovery facts readable as inline columns in host-generated schemas, following Jazz's Better Auth adapter pattern. Reserve JSON for variable structured inputs.

## Representation status

Keep owner-local values in the existing tables. Current-period state supports allowance accounting; retained report intent and results support replay.

| Stored facts | Status and direction |
| --- | --- |
| Current allowance period | Retain `baseConsumed`, `anchorAt`, and `periodOrdinal`. Derive availability under [[allowances#Allocations and access]]. |
| Report decisions | Retain Customer, attempt identity, Feature, normalized amount, and success. Derive consumed quantity as the amount on success, otherwise zero. Store no decision timestamp, order, or `deductions`. |
| Purchase attempts | Core owns admission, occupancy, storage, and replay. Retain the fields below; Stripe keeps a separate provider extension. |
| Accepted coverage | Native segment bounds use the lifecycle representation below. See [[subscriptions#Prospective coverage restoration]]. |

These are approved representation targets, not validation claims. [[stripe#Payment coverage evidence|Stripe payment outcomes]] remain separate from allowance accounting.

Remove generic `recordedAt`, `updatedAt`, and `syncedAt` columns from core and Stripe-owned records. Keep required lifecycle instants, periods, cutoffs, retry origins, purchase `admittedAt`, invoice `createdAt`, and webhook receipt and claim times.

Assignments exist only after accepted activation. Derive structural phase as `ended` when `endedAt` is non-null, otherwise `assigned`. Keep the immutable predecessor, coverage, and end cutoff. Derive scheduled summaries from confirmed future purchases, not provisional assignments.

Follow [[storage#Jazz transaction acceptance|atomic acceptance]], [[subscriptions#Purchase occupancy|occupancy]], and [[subscriptions#Same-Plan resume|resume rules]]. Store no lifecycle counters or phase column.

Allowance queries select activated assignments with no cutoff and, separately, activated assignments whose cutoff is still future. Future purchases contribute no allocations. Public phase remains derived; it does not define eligibility.

For an activated assignment, null `coverageEndsAt` means open-ended coverage. The segment starts at `coverageStartsAt ?? effectiveAt`. Restoration retains a later start without overwriting activation. Keep `endedAt` separate; it can stop eligibility before coverage expires.

Retain only the current coverage segment and existing allowance accounting. Do not add interval history, invoice-line snapshots, or another assignment solely for restoration. Earlier report decisions remain authoritative.

Metered accounting is uninitialized when all period fields are null. Boolean allocations have no metered period. Store no earning flag. [[allowances#Renewal boundaries]] owns renewal and restoration.

The Entitlement row ID provides stable consumption ordering. Together with `periodOrdinal`, it identifies the current period without another stored identifier. `periodOrdinal` selects a boundary derived from `anchorAt` and the reset interval. Assignment `sourceAssignmentId` retains replacement and provider ownership; accounting does not inherit predecessor consumption.

[[storage#Exact quantity representation|Separate amounts]] preserve allocation identity without one row per amount. [[storage#Report acceptance|Storage]] owns atomic acceptance across receipts, Entitlements, and assignments.

Evidence: Jazz's [schema builders](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/dsl.ts) define native columns and JSON schema support.

### Embedded JSON encoding

Declare fixed stored facts directly in Jazz schemas. Validate action-specific groups at storage boundaries without reconstructing a second storage model.

- JSON quantities use decimal strings because JSON cannot hold native `bigint`. Convert directly to `bigint` at accounting boundaries, never through `number`.
- Instants use UTC text in `YYYY-MM-DDTHH:mm:ss.sssZ` form so JSON preserves their precision.
- Nullable fields are explicit nulls. Provider collections distinguish unobserved null from observed empty `[]`.
- Use plain `s.json()` for variable object inputs such as the retained schedule source phase. Validate these inputs at read/write boundaries; do not export verbose generated JSON Schemas or a separate public codec API.

The billing representation targets fresh stores. The managed Stripe app keeps only its latest migration and snapshot. Older upgrade paths are not retained. General [[setup#Integration configuration and lifecycle#Host-managed generation|whole-app migration ownership]] is unchanged.

### Accounting query validation

Candidate growth, snapshot reconstruction, and transaction-query costs remain unverified for current-period accounting.

Preserve [[allowances#Consumption ordering|reset boundaries and tie-breakers]], not array order. Do not load unrelated history or limit allowance to meet a storage constraint.

Compare query plans and measured work for allowance reads and reconciliation. Ordering can require sorting, and snapshot reconstruction can examine unrelated changes. An index declaration does not prove bounded work.

Inspect generated indexes and supported slow-query plans against actual filters and ordering. A returned batch limit does not bound sorting or history reconstruction. Apply this verification to [[stripeSchema#Stripe tables#Lookup and uniqueness constraints|Stripe lookups]] as well; no numeric performance target is selected.

Evidence: Jazz's [index builder](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/schema-dsl/table.ts) and [SQL compiler](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/crates/jazz/layers/db/src/compile.rs) define the available query mechanisms.

## Core tables

These working physical names represent the responsibilities in [[storage#Billing state|Storage]]. `products` stores Plans and does not introduce a separate Product concept.

| Working table | Core responsibility |
| --- | --- |
| `synza_features` | Reusable Feature definitions. See [[catalog#Features]]. |
| `synza_products` | Logical Plans and their retained exact versions. See [[catalog#Version publication]]. |
| `synza_product_features` | Versioned inclusion terms. See [[catalog#Plan feature terms]]. |
| `synza_customers` | Billing identities and accepted profiles, separate from provider Customer records. See [[customers#Identity]]. |
| `synza_subscriptions` | Accepted exact-Plan-version assignments, not provider subscription mirrors. See [[subscriptions#Assignment identity]]. |
| `synza_entitlements` | Feature allocations and their accounting. See [[allowances#Allocations and access]]. |
| `synza_report_receipts` | Lasting report decisions while the Customer is retained, including successes and refusals. See [[allowances#Report identity and replay]]. |
| `synza_purchases` | Core-owned purchase admission, occupancy, and retained replay. See [[purchases#Identity and captured intent]]. |

The purchase record retains `id`, `customerId`, `requestKey`, `planVersionId`, `sourceAssignmentId`, `outcome`, `resultAssignmentId`, `admittedAt`, `replacementTiming`, `scheduledFor`, and `terminalReason`. Source, boundary, result, and terminal reason are nullable until applicable. No extra refusal-receipt table is selected.

`synza_subscriptions.acceptedFuturePurchaseId` is a nullable purchase relation for confirmed future intent. The referenced purchase retains the exact target and boundary. `scheduledFor` belongs to purchases, not subscriptions. Pending replacements remain separate; `resultAssignmentId` stays null until activation. Clear the pointer only through verified withdrawal, replacement, closure, or activation acceptance.

`replacementTiming` is a nullable native `immediate | periodEnd` enum. Capture it for new same-currency paid replacements under [[purchases#Identity and captured intent|purchase capture]]. Cross-currency replacements leave it null. This retains accepted timing, not a provider recipe version.

Terminal replay and Customer-removal reads do not require `replacementTiming`.

Derive the requested logical Plan from the retained exact version. Follow [[purchases#Reentry and replay]] for terminal reads. Derive selection versus resume from immutable capture only for unfinished work.

Customer removal deletes owned purchases without storing an intermediate terminal reason. [[purchases#Retention and closure]] owns closure meaning and request retention.

### Customer identifiers

Store the [[customers#Public Customer ID|host-defined public ID]] on the Customer record alongside its native Jazz row UUID.

The row UUID supports internal billing relationships. It is not the Caller's Jazz account UUID. The Customer record maps the public ID to its row UUID; no additional mapping table is required.

[[storage#Customer identifiers|Storage]] owns uniqueness acceptance. Identifiers are not credentials.

The Customer row stores `removalId` while removal is pending. Final [[customers#Removal|Customer removal]] logically deletes its owned billing records and leaves no public-ID reservation; it does not delete shared catalog data.

Customer-owned provider associations, operations, invoice projections, and payment-method projections follow that deletion scope. Shared webhook records follow [[stripeExecution#Processing and recovery decisions|their separate retention contract]]. Logical deletion does not promise physical erasure of Jazz history.

## Quantity fields

Native quantity columns use `s.bigint()` and signed 64-bit storage. Embedded JSON quantities use decimal strings; SQLite's integer range does not apply to those strings.

[[storage#Exact quantity representation|Storage]] owns exact arithmetic and overflow constraints. A derived total need not fit one persisted field.

Keep amounts tied to their source allocations or reports rather than storing an unbounded combined quantity in one field. [[storage#Quantity bounds and verification|Storage]] owns bound and conservation verification. [[schema#Representation status#Embedded JSON encoding|Embedded JSON encoding]] owns the exact string representation; totals remain native application-side `bigint`.

## Remaining representation work

Verify bounds, conservation, and [[schema#Representation status#Accounting query validation|accounting-query costs]]. Valid shapes alone do not establish correct accounting or production capacity.

Use [[setupCustomer|Customer setup]], [[reportUsage|Usage reporting]], and [[selectPlan|Plan selection]] to identify reads and writes. [[storage|Storage]] owns atomic acceptance.
