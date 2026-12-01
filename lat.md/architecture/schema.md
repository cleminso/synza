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

- Include fields for display, lifecycle inspection, synchronization, diagnostics, and testing.
- Remove unused fields, ambiguous flags, and duplicate representations of the same responsibility. Keep core facts distinct from provider observations.
- For each table, record its purpose, fields, types, nullability, defaults, and relationships.
- Link uniqueness and write constraints to their governing invariants and acceptance contracts.
- Justify indexes through required queries. Do not infer uniqueness from an ordinary index.
- Mark proposed fields and unresolved choices. Do not fill gaps with assumed defaults.
- Link lifecycle, retention, and migration requirements to their owners instead of repeating them.

## Representation status

Keep owner-local values in the existing tables. Current-period state supports allowance accounting; retained report intent and results support replay.

| Stored facts | Status and direction |
| --- | --- |
| Current allowance period | Native `limit`, `baseConsumed`, `anchorAt`, `periodId`, `periodOrdinal`, and `periodGranted` hold current state. Derive remaining units; do not store a second total. |
| Report decisions | Retain normalized intent, success or refusal, and consumed quantity. Do not persist receipt `deductions`; historical allocation attribution is not required for replay. |
| Accepted coverage | Native `coverageEndsAt` bounds continuous coverage from `effectiveAt` under [[subscriptions#Accepted access]]. |

The [native schema](../../packages/synza/src/jazz/billing.schema.ts) uses the existing tables. [[stripe#Payment coverage evidence|Stripe payment outcomes]] remain separate from allowance accounting.

For an activated assignment, null `coverageEndsAt` means open-ended coverage. Lifecycle and activation facts distinguish unactivated assignments from open-ended coverage. Keep `endedAt` separate; it can stop eligibility before coverage expires.

Null period fields mean uninitialized metered accounting; Boolean allocations have no metered period. `periodGranted` defaults to `false` and distinguishes an unearned period from an earned period, including an exhausted one. A zero balance or consumption count alone does not establish earning.

`periodId` is the stable allocation identity across Continue replacements. `periodOrdinal` selects a boundary derived from `anchorAt` and the reset interval. Assignment `sourceAssignmentId` identifies the immediate predecessor for one-time consumption inheritance; no Entitlement predecessor pointer is retained.

[[storage#Exact quantity representation|Separate amounts]] preserve allocation identity without one row per amount. [[storage#Report acceptance|Storage]] owns atomic acceptance across receipts, Entitlements, and assignments.

Evidence: Jazz's [schema builders](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/dsl.ts) define native columns and JSON schema support.

### Embedded JSON encoding

Effect Schemas provide one definition for stored shapes, validation, inferred types, and generated JSON Schema. This avoids divergent declarations.

- JSON quantities use decimal strings because JSON cannot hold native `bigint`. Convert directly to `bigint` at accounting boundaries, never through `number`.
- Instants use UTC text in `YYYY-MM-DDTHH:mm:ss.sssZ` form so JSON preserves their precision.
- Nullable fields are explicit nulls. Provider collections distinguish unobserved null from observed empty `[]`.
- Generate Jazz definitions with `Schema.toStandardJSONSchemaV1`. Payload schemas describe structure; encoding validation and conversion belong at actual read/write boundaries, not a separate public codec API.

The billing representation targets fresh stores with replacement generated baselines. It requires no existing-store migration or legacy decoder. General [[setup#Integration configuration and lifecycle#Host-managed generation|whole-app migration ownership]] is unchanged.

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

A separate core `subscription_receipts` table is not selected.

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
