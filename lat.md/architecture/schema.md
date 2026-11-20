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

Keep owner-local values in the existing tables. Native columns hold fixed details; validated JSON groups related snapshots and accounting evidence.

| Stored facts | Status and direction |
| --- | --- |
| Accounting events | JSON on the Entitlement keeps boundary effects and appended corrections together. These are accounting evidence, not [[appEvents]]. |
| Report deductions | Immutable JSON on the receipt preserves original attribution for replay. |
| Accepted access intervals | JSON on the assignment preserves gaps and open ends under [[subscriptions#Accepted access]]. |

This shape adds no tables or observation flags. Keeping related values together simplifies ownership and atomic writes; collection growth remains subject to query validation.

[[storage#Exact quantity representation|Separate amounts]] preserve allocation identity without one row per amount. [[storage#Report acceptance|Storage]] owns atomic acceptance across receipts, Entitlements, and assignments.

Evidence: Jazz's [schema builders](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/dsl.ts) define native columns and JSON schema support.

### Embedded JSON encoding

Effect Schemas provide one definition for stored shapes, validation, inferred types, and generated JSON Schema. This avoids divergent declarations.

- JSON quantities use decimal strings because JSON cannot hold native `bigint`. Convert directly to `bigint` at accounting boundaries, never through `number`.
- Instants use UTC text in `YYYY-MM-DDTHH:mm:ss.sssZ` form so JSON preserves their precision.
- Accounting entries use `type` to distinguish variants. Other entries need no tag.
- Nullable fields are explicit nulls. Provider collections distinguish unobserved null from observed empty `[]`.
- Coverage and accounting entries default to `[]`. Deductions are required; refusals store `[]`.
- Generate Jazz definitions with `Schema.toStandardJSONSchemaV1`. Payload schemas describe structure; encoding validation and conversion belong at actual read/write boundaries, not a separate public codec API.

Native columns outside these collections remain unchanged. [[setup#Integration configuration and lifecycle#Host-managed generation|Whole-app migrations]] govern existing stores; declarations alone do not migrate data.

### Accounting query validation

Embedded collections simplify storage but require reading relevant entries. Growth, historical reconciliation, and transaction-query costs remain unverified.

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

Represent pending removal durably so admission and recovery can resolve it. Exact fields and cleanup checkpoints remain representation work. Final [[customers#Removal|Customer removal]] logically deletes its owned billing records and leaves no public-ID reservation; it does not delete shared catalog data.

Customer-owned provider associations, operations, invoice projections, and payment-method projections follow that deletion scope. Shared webhook records follow [[stripeExecution#Processing and recovery decisions|their separate retention contract]]. Logical deletion does not promise physical erasure of Jazz history.

## Quantity fields

Native quantity columns use `s.bigint()` and signed 64-bit storage. Embedded JSON quantities use decimal strings; SQLite's integer range does not apply to those strings.

[[storage#Exact quantity representation|Storage]] owns exact arithmetic and overflow constraints. A derived total need not fit one persisted field.

Keep amounts tied to their source allocations or reports rather than storing an unbounded combined quantity in one field. [[storage#Quantity bounds and verification|Storage]] owns bound and conservation verification. [[schema#Representation status#Embedded JSON encoding|Embedded JSON encoding]] owns the exact string representation; totals remain native application-side `bigint`.

## Remaining representation work

Verify bounds, conservation, and [[schema#Representation status#Accounting query validation|accounting-query costs]]. Valid shapes alone do not establish correct accounting or production capacity.

Use [[setupCustomer|Customer setup]], [[reportUsage|Usage reporting]], and [[selectPlan|Plan selection]] to identify reads and writes. [[storage|Storage]] owns atomic acceptance.
