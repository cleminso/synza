# Architecture refactor

Track the structural refactor across existing responsibilities. Lat owns contracts; the linked ledgers own feature work.

## Contents

- [Scope](#scope)
- [Agreed direction](#agreed-direction)
- [Module and file guidance](#module-and-file-guidance)
- [Audit findings](#audit-findings)
- [First complexity audit](#first-complexity-audit)
- [Second architecture audit](#second-architecture-audit)
- [Purchase dependency proposal](#purchase-dependency-proposal)
- [Approved retained-state simplification](#approved-retained-state-simplification)
- [Execution and acceptance](#execution-and-acceptance)
- [Existing work owners](#existing-work-owners)

## Scope

Rework implemented execution paths, not only folder names. Keep the existing storage model, agreed public API, and business guarantees. Entries below record completed slices, not full-refactor completion.

- [x] [done] Establish core purchase ownership and Stripe continuation.
  - Outcome: core owns purchase admission, replay, transition policy, and local acceptance. Stripe supplies transaction-local facts and provider continuation.
  - Evidence: [core selection](../packages/synza/src/subscription/subscribe.service.ts), [Free purchase acceptance](../packages/stripe/test/subscription/freePurchase.test.ts), [Customer setup](../packages/synza/test/customer/upsertCustomer.test.ts), [Catalog versions](../packages/synza/test/catalog/versions.test.ts), and [callback identity](../packages/stripe/test/subscription/callbacks.test.ts).
  - Limits: local Jazz and Stripe transport doubles establish only the exercised guarantees. Live-provider compatibility and the excluded features remain with their existing owners.

- [x] [done] Place Stripe notification consumers with their operation owners.
  - Scope: group Checkout execution and its consumer under `checkout/`; place subscription, invoice, and saved-method consumers with their owners. Keep cross-domain paid-invoice coordination and delivery machinery under `webhook/`.
  - Outcome: [schedule reconciliation](../packages/stripe/src/subscription/scheduleReconciliation.service.ts) prepares domain acceptance; its [consumer](../packages/stripe/src/subscription/consumeScheduleNotification.ts) owns claims and atomic receipt completion. Checkout, invoice, and saved-method consumers are beside their operation owners.
  - Evidence: [schedule checks](../packages/stripe/test/subscription/scheduleNotification.test.ts) cover changed successor evidence, confirmed conflict retries without provider rereads, preserved state, and callback suppression.
  - Limits: native Jazz checks use Stripe transport doubles. Live-provider behavior remains unverified.
  - Exclusions: no Payment domain, storage changes, public exports, or new billing behavior.

- [x] [done] Align internal names with their actual responsibilities.
  - Scope: shared Stripe client and request options, purchase binding, webhook processing schemas, and billing storage errors.
  - Outcome: callers use the shared [Stripe client](../packages/stripe/src/internal/stripeClient.ts), [request options](../packages/stripe/src/internal/stripeRequest.ts), [purchase binding](../packages/stripe/src/subscription/purchase.binding.ts), [processing schemas](../packages/stripe/src/webhook/processing.schema.ts), and [storage error classifier](../packages/synza/src/error/billingStorageError.ts). Public symbols and runtime behavior are unchanged.
  - Limits: naming changes do not remove dependency cycles or establish live-provider compatibility.
  - Exclusions: optional filename normalization, public symbol changes, and dependency-cycle changes.

- [x] [done] Align test placement with the responsibility under test.
  - Scope: use production responsibility names for test folders; keep domain scenarios intact. Shared delivery checks stay under `webhook/`; runtime admission and processing checks belong under `setup/`.
  - Outcome: domain suites follow their operation owners. [Delivery checks](../packages/stripe/test/webhook/ingress.test.ts), [runtime admission](../packages/stripe/test/setup/admission.test.ts), and [assembled lifecycle checks](../packages/stripe/test/setup/billingLifecycle.test.ts) have distinct locations. Imports and evidence links use the replacement paths.
  - Evidence: existing assertions, scenarios, fixture exports, and generated files are preserved. The shared [billing fixture](../packages/stripe/test/fixtures/billing.fixture.ts) supports cross-domain scenarios without importing test modules.
  - Limits: organization changes add no billing behavior or live-provider verification.
  - Exclusions: no new test harness, suite splits, source behavior changes, or public symbol changes.

- [x] [done] Share frozen paid-upgrade request interpretation in one [decoder](../packages/stripe/src/subscription/paidTransition.storage.ts).
  - Evidence: [command](../packages/stripe/test/subscription/upgradePurchase.test.ts) and [notification](../packages/stripe/test/subscription/upgradePending.test.ts) checks preserve errors, state, and forbidden effects for malformed frozen requests.
  - Limits: native Jazz with Stripe transport doubles; live-provider compatibility remains unverified.

Missing features remain with their existing owners. Public initialization, generation tooling, HTTP/browser commands, public reads, portal execution, cross-currency completion, and Polar implementation are not additions to this structural scope.

Existing internal operation binding is sufficient for the refactor. Public initialization is not a prerequisite.

Synza is not live and has no production data to preserve. Do not add compatibility layers solely to retain obsolete implementation. Ask before destructive local-data operations; no storage redesign or data reset is part of this work.

## Agreed direction

Use the existing [execution boundaries](../lat.md/architecture/boundaries.md) and [provider contract](../lat.md/interfaces/provider.md).

| Agreement                                                                                                                                   | Refactor consequence                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Core defines what must be true. The integration establishes provider-specific evidence. Jazz atomically accepts the permitted local change. | Move misplaced business decisions without moving provider protocol into core.                                                           |
| Synza is provider agnostic. Stripe is first; Polar is planned.                                                                              | Do not rename Stripe operations into a generic provider API. Derive internal interfaces from business requirements and actual callers.  |
| One provider is bound per billing instance.                                                                                                 | Mixed-provider billing and migration between providers are separate work.                                                               |
| Operations expose business decisions.                                                                                                       | Keep business branches explicit and verification and recovery details near their callers.                                               |
| Strong guarantees do not justify every existing mechanism.                                                                                  | Examine handwritten types, wrappers, repeated rules, and fragmented helpers. Keep only abstractions that enforce a real responsibility. |
| Purchase reentry and provider-request retry are different.                                                                                  | Core owns captured intent and business replay. The integration preserves original remote request identity and retry constraints.        |
| Purchase is not another top-level billing entity or architectural layer.                                                                    | Keep purchase work within Subscriptions. Add no workflow engine, command bus, or generic recovery framework.                            |
| Existing records already separate core assignments from provider work.                                                                      | Correct code ownership without splitting tables or redesigning storage.                                                                 |

The operation sequence is a reading model, not a universal workflow. Provider work can require several steps. Revalidate relevant local facts after provider I/O; sharing a rule does not permit reusing stale authorization.

## Module and file guidance

Choose file boundaries from Synza responsibilities and invariants.

- Existing Entitlement accounting now lives under `packages/synza/src/entitlement/`. This is not a new domain; the [Allowances ledger](allowances.md) retains its work.
- Add no standalone Payment domain for this refactor.
- Use descriptive `.<kind>` filenames. Useful roles include `.model.ts`, `.service.ts`, `.storage.ts`, `.schema.ts`, and `.api.ts`; existing kinds can remain where they explain the code.
- Do not require the same file set in every folder. A service file groups operations; it does not require an Effect service.
- Keep small private rules and helpers near their callers. Extract repeated behavior only when it has the same meaning.
- Keep pure decisions separate from I/O. Use Effect for orchestration, dependencies, failures, and resource lifetime.
- Use services, Layers, and scopes only where actual dependency composition or ownership needs them. Inspect installed Effect/Jazz APIs before retaining custom machinery.
- Follow the optional [operation reading order](../lat.md/architecture/boundaries.md#operation-structure): essential input/results, owned failures, exported operation, then relevant decisions and helpers.
- Make business branches and verification stages explicit. Avoid large predicates, mutable cross-branch state, and repeated option plumbing where a clearer local structure suffices.
- Refactor ownership, function bodies, and file boundaries together through complete paths. Do not finish a folder reshuffle before addressing contents.
- Preserve user-owned staged entries and unrelated edits. Change the Git index only when the user explicitly requests that operation.

The [terminology matrix](../lat.md/architecture/boundaries.md#domain-building-blocks) distinguishes responsibility, code role, operation type, and technical primitive. Observation is an operation, not a mandatory layer in every module.

## Audit findings

These findings describe the prior audit, not current defects. Links point to current owners and the structural treatment. Verification remains limited to the evidence above.

| Finding                                                                                                            | Evidence                                                                                                                                                                                                                                                                                                                      | Refactor guidance                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider-neutral transition and admission rules lived in Stripe. Core acceptance repeated some predicates.         | [Core purchase policy](../packages/synza/src/subscription/purchase.policy.ts), [core admission](../packages/synza/src/subscription/purchaseAdmission.service.ts), [assignment lifecycle](../packages/synza/src/subscription/assignment.storage.ts), [Stripe adapter](../packages/stripe/src/subscription/purchase.binding.ts) | Core now owns supplied-fact transition policy and admission. Retain transaction-time checks; admission, acceptance, and defaults are not equivalent validators. |
| Subscription routing mixed replay, admission, local activation, and dispatch details.                              | [Core selection](../packages/synza/src/subscription/subscribe.service.ts), [Stripe entry point](../packages/stripe/src/subscription/subscribe.command.ts)                                                                                                                                                                     | Core coordinates selection, local acceptance, and callbacks. Stripe supplies continuation. Verify preserved transaction boundaries.                              |
| Paid fact loading interleaved storage reads, decoding, and evidence selection.                                     | [`readPaidPurchase`](../packages/stripe/src/subscription/paidPurchase.storage.ts), [core policy](../packages/synza/src/subscription/purchase.policy.ts)                                                                                                                                                                       | Separate supplied-fact decisions from I/O where this improves reading.                                                                                          |
| Subscription verification combined distinct stages in one body.                                                    | [`verifySubscriptionEvidence`](../packages/stripe/src/subscription/evidence.provider.ts)                                                                                                                                                                                                                                      | Name verification stages; do not create one file per stage or collapse distinct evidence requirements.                                                          |
| Observation preparation and acceptance shared mutable intermediate values.                                         | [`preparePaymentMethodObservation`](../packages/stripe/src/payment-method/defaultObservation.service.ts)                                                                                                                                                                                                                      | Make prepared facts and acceptance conditions clear. Preserve the transaction-local acceptance function.                                                        |
| Customer defaults constructed assignments and Entitlements separately from ordinary activation.                    | [Customer upsert](../packages/synza/src/customer/upsertCustomer.command.ts), [assignment accounting](../packages/synza/src/entitlement/entitlement.storage.ts)                                                                                                                                                                | Compare semantics before sharing construction. Preserve default selection and occupancy rules.                                                                  |
| A Free-only filename contained the full assignment lifecycle.                                                      | [Assignment storage](../packages/synza/src/subscription/assignment.storage.ts)                                                                                                                                                                                                                                                | The filename now reflects lifecycle ownership.                                                                                                                  |
| Financial observations depended on helpers under purchase-specific modules.                                        | [Invoice observation](../packages/stripe/src/invoice/observation.provider.ts), [payment-method observation](../packages/stripe/src/payment-method/defaultObservation.service.ts), [resource helpers](../packages/stripe/src/internal/stripeResource.ts), [error mapping](../packages/synza/src/error/billingOperationError.ts)      | Resource helpers have integration ownership; shared error encoding is core-owned. Verify callers; avoid a generic utility collection.                                                     |
| Retained-request decoding, request-list updates, identity checks, storage shapes, and Promise conversion repeated. | [Checkout storage](../packages/stripe/src/checkout/purchase.storage.ts), [paid-transition storage](../packages/stripe/src/subscription/paidTransition.storage.ts), [Promise exports](../packages/stripe/src/index.ts)                                                                                                         | Consolidate equivalent mechanics only. Generated Jazz types need compiler evidence before replacing handwritten contracts.                                      |

Existing useful patterns include pure transition decisions, shared allowance accounting, database-only conflict retries, prepared acceptance functions, and callbacks after acceptance. Preserve these capabilities rather than replacing them for naming consistency.

## First complexity audit

Historical audit after the initial ownership slice. Findings are investigation inputs, not a current backlog or implementation approval.

Observed dependencies before the purchase extraction:

- Compiler-resolved imports confirm one runtime cycle group: [purchase binding](../packages/stripe/src/subscription/purchase.binding.ts), [Checkout execution](../packages/stripe/src/checkout/purchase.service.ts), [paid execution](../packages/stripe/src/subscription/paidPurchase.service.ts), and [upgrade execution](../packages/stripe/src/subscription/upgradePurchase.service.ts).
- Including type dependencies adds the subscribe command, callbacks, and reconciliation to that group. [Allowance models](../packages/synza/src/entitlement/entitlement.model.ts), [accounting](../packages/synza/src/entitlement/accounting.model.ts), and [reads](../packages/synza/src/entitlement/entitlement.read.ts) form a separate type-involving cycle, not a runtime cycle.
- Stripe imports Synza; no production Synza import resolves to Stripe. Internal cross-package imports are permitted; their existence alone is not a defect.

Related reduction proposals:

| Work group | Evidence | Direction and limits |
| --- | --- | --- |
| Purchase dependencies | Purchase binding maps durable facts and dispatches executors. Those executors import selection adaptation back from the binding. Paid and upgrade execution also import each other. | Separate transactional readers and acceptance helpers from dispatch first. A merged executor is not justified by current evidence. |
| Same-phase facts | [Admission](../packages/synza/src/subscription/purchaseAdmission.service.ts) and `readPaidPurchase` reload versions, assignments, and operation history without intervening writes. | Reuse plain facts within that unchanged transaction phase. Preserve predicate reads, replay precedence, error order, and decision instants. Reread after relevant writes or provider work and on each transaction retry. No shared cache or generic transaction context. |
| Frozen requests and removal | Extend the retained-request finding above. [Upgrade routing](../packages/stripe/src/subscription/upgradeNotificationBinding.ts), reconciliation, and [Customer removal](../packages/stripe/src/customer/removeStripeCustomer.command.ts) interpret related wire shapes. Removal decodes requests but returns raw rows for later classification. | Share exact request-shape interpretation and retain decoded facts. Keep send permission, causal correlation, source attribution, sender completion, and removal permission distinct. |
| Preparation and observations | [Invoice observation](../packages/stripe/src/invoice/observation.service.ts) and saved-method observations repeat connection and active-Customer association checks. Purchase verification sometimes reloads supplied provider observations. | Name preparation stages and share equivalent mechanisms. Remove a provider read only when the supplied observation proves the same claim. Preserve domain errors, revision fences, and acceptance-time checks. |

Conditional or rejected reductions:

- Reusing ordinary Free activation for Customer defaults is unproved. Verify sequence ownership, uncertain-acceptance evidence, and allocation equivalence before replacing the setup path.
- Shared webhook completion is optional, lower-priority restructuring. Share only an identical claim/input/completion protocol; keep consumer policies and provider work outside it.
- Accounting lookup and decoded-fact reuse may reduce repeated history scans. Preserve all allocation effects and accepted deductions; equivalence remains unproved.
- No large native Effect replacement is established. Keep conflict-only `billingTransaction`, uncertain-completion classification, resource ownership, and native query metadata. More services or Layers are not a reduction by themselves.

Track contract gaps under [Allowances](allowances.md), [Customers](customers.md), and [Setup](setup.md). Select combined scopes under [Execution and acceptance](#execution-and-acceptance).

Limits: the import graph establishes dependency structure, not semantic equivalence. Proposals preserve the host API, provider independence, storage, and billing guarantees. Disposable probes are not retained regression coverage. Local Jazz and Stripe doubles do not establish live-provider compatibility. The Effect architecture audit remains separate.

## Second architecture audit

Derive Effect structure from owned decisions, capabilities, atomic acceptance, and resource lifetimes. This agreed direction does not approve production changes.

Use the [responsibility map](../lat.md/domain/domain.md#responsibility-map) and [building blocks](../lat.md/architecture/boundaries.md#domain-building-blocks), not a service-per-domain template.

| Mechanism | Use |
| --- | --- |
| Pure function | Decide from supplied facts without I/O or clock lookup. |
| Explicit parameter | Carry request identity, decision time, evidence, and transaction handles. |
| Capability record | Expose required behavior. Keep `CustomerProvider` and `PurchaseIntegration`; no mandatory new Context registrations. |
| Context service | Supply capabilities when concrete Effect consumers need contextual selection or shared resolution. |
| Layer | Assemble dependencies or acquire owned resources; do not run billing decisions or cache transaction facts. |

Keep startup, instance resources, workers, commands, transaction attempts, and callback waits distinct. The [lifecycle contract](../lat.md/interfaces/setup.md#synza-lifecycle) defines processor and admitted-call drainage. Calls keep caller context and cancellation; no callback shutdown signal or cleanup-retry protocol is required.

Qualifications:

- Replay skips current billing eligibility, not action authorization, identity matching, or required correlation. [Approved retained-state simplification](#approved-retained-state-simplification) supersedes the former blanket destination-policy requirement.
- Core owns provider-independent callback trigger rules. Stripe may report accepted changes. No event bus is required.
- Financial observations and callbacks are responsibilities, not mandatory new modules or services.
- Free-to-paid Checkout illustrates admission, frozen request, provider work, verification, atomic acceptance, and callback dispatch. Other scenarios retain their own order and acceptance boundaries.

Native choices: compose the [evidence-verification chain](../packages/stripe/src/subscription/evidence.provider.ts) directly instead of nesting `runPromise`. Preserve errors and interruption semantics; Effect interruption does not prove remote cancellation. Keep selective conflict retry, non-owning Jazz bridges, and cooperative worker disposal. Do not add owning Jazz Layers or `ManagedRuntime` solely for processor cleanup.

[Alchemy](https://alchemy.run/domain/what-is-ddd/) supports decisions and capabilities, not adoption of its event-sourced runtime. Services and Layers establish neither atomic acceptance nor durable recovery.

## Purchase dependency proposal

Completed dependency slice: remove the purchase runtime cycle by separating transaction-local work from dispatch. The constraints below applied to this slice, not later path-level work.

Paths in the source map are relative to `packages/stripe/src/`.

| Source | Move or keep |
| --- | --- |
| `subscription/purchase.storage.ts` | Keep row/table contracts. Move and export `purchaseOperationFacts`, `readSourceOperation`, `makePurchaseStore`, and Stripe `resolveCapturedSelection` from the binding. Export its shared error as `incompletePurchaseEvidenceError`, preserving code/message. Keep `operationIdentityFacts` and `openOperationFacts` private. |
| New `subscription/paidPurchase.storage.ts` | Move `PaidPurchaseTables`, `readPaidPurchase`, original-period evidence helpers, `readFuturePurchases`, and `clearLocalFuture` from paid execution. Export the table type and three operations; keep evidence helpers private. |
| `subscription/purchase.binding.ts` | Keep `makePurchaseIntegration`, admission writes, execution checks, and dispatch. Import moved helpers. |
| `subscription/paidPurchase.service.ts` | Keep `continuePaidPurchase` and its provider/final-acceptance bodies. Import moved readers and clearance. Keep its one-way upgrade dispatch. |
| `subscription/upgradePurchase.service.ts`, `checkout/purchase.service.ts` | Keep executors and exports. Redirect selection, paid-reader, clearance, and table-type imports as applicable. |
| `subscription/{subscribe.command,consumeLifecycleNotification,consumeUpgradeNotification,upgradeNotificationBinding,reconciliation.service,scheduleReconciliation.service}.ts`, `checkout/consumeCompletedNotification.ts`, `webhook/consumeInvoicePaid.ts` | Redirect `PaidPurchaseTables` imports only. |
| All other source in `packages/*` | Keep, including core policy/acceptance, provider protocols, evidence verification, callbacks, Customer removal, and setup. |

Use `PurchaseTables & SubscriptionTables` for the moved selection adapter; do not import paid-storage types back into purchase storage. Compiler checks must preserve generated-table compatibility. Existing command/binding/callback type cycles are not this slice's target.

Target dependency direction: binding → Checkout; binding → paid execution → upgrade execution; executors → paid storage → purchase storage. Storage must not import executors or binding. Remove moved definitions from their old owners; add no compatibility re-exports.

Outcome: [purchase facts](../packages/stripe/src/subscription/purchase.storage.ts) and [paid transaction work](../packages/stripe/src/subscription/paidPurchase.storage.ts) are separate from dispatch. The compiler-resolved runtime graph is acyclic. Existing type-only cycles remain outside this slice.

| Other affected surface | Move or keep |
| --- | --- |
| `packages/*/test/**`, `packages/synza/typetest/**` | Keep suites, assertions, imports, and scenario ownership. The `freePurchase.test.ts` factory import stays because the binding factory stays. |
| Both packages' `test/fixtures/**`, including generated hosts, permissions, app data, and migration snapshots | Keep fixture exports and data. Do not regenerate. |
| `packages/*/src/{index,effect,schema}.ts`, manifests, lockfile, `tsconfig.json`, `vite.config.mts` | Keep public exports, dependencies, aliases, and discovery. Add no public storage exports. |
| Documentation and `@lat` references | Retarget this record's `readPaidPurchase` evidence link when its definition moves. Preserve historical findings and add the resulting graph evidence. Keep existing test links, contract references, and helper-attached comments. Other references remain valid because binding and executor paths stay. |

Preserve function bodies except the error-factory name and selection table annotation. Keep read/validation order, clocks, transaction boundaries, post-write/provider rereads, request identities, and sanitized errors unchanged. This slice removes dependencies; it claims no line-count reduction.

Verify compiler-resolved runtime cycle removal, compiler/type checks, native Node imports, and local scenarios for admission/replay, Checkout completion, upgrades, scheduling, renewal, removal, and restart. Preserve atomic billing/receipt acceptance and forbidden provider effects. Review implementation and any changed test assertions separately.

## Approved retained-state simplification

The implemented retained-state slice replaces obsolete assumptions under the linked Lat contracts. Linked responsibility ledgers own its local evidence and validation limits.

- [Subscriptions](subscriptions.md) owns native requested Plan identity, self-contained terminal replay, and Checkout request-owned URLs.
- [Customers](customers.md) owns cleanup steps, complete current-attempt discovery, the durable DELETE prerequisite barrier, and final native identity fencing.
- [Stripe execution](stripeExecution.md#remote-mutation-recovery) owns acceptance-time compaction, essential correlation, and causal execution versus current-state sender proof.
- [Billing API](billingApi.md) owns invocation destination approval and public-surface parity.

The [native operation groups](../lat.md/architecture/stripeSchema.md#subscription-linkage) replace the earlier pending compact encoding: immutable account/mode, original upgrade invoice/request, original schedule/create/update correlation, and verified source-cancellation request. `requestedPlanId` is unchanged.

Use replacement fresh-store baselines under the existing [schema policy](../lat.md/architecture/schema.md#embedded-json-encoding). No legacy decoder, existing-store migration, or local-data deletion is authorized. This approved baseline change supersedes this record's earlier keep-generated-data constraint only for the affected representation.

Preserve prior evidence as history. Inventory retention, blanket navigation gating, and wire-body-dependent accepted readers do not govern the replacement. [Native correlation](../packages/stripe/test/subscription/nativeCorrelation.test.ts), [sender ownership](../packages/stripe/test/subscription/senderOwnership.test.ts), and [DELETE admission](../packages/stripe/test/customer/removalAdmission.test.ts) provide local evidence. Live-provider, crash-loss, remote-authority, separate-process, and existing-store migration limits remain.

## Execution and acceptance

Fix confirmed contract gaps and simplify the same complete execution path together. Preserve billing capabilities, the host API, provider independence, storage, and required guarantees.

Keep independent cleanup local. Review the affected complete path before adding non-webhook commands, configured reads or portal execution, managed-storage ownership, or new Purchase capabilities. Do not wait for all feature ledgers to be complete before reviewing structure.

1. Trace callers and owning contracts. Confirm gaps; challenge extra guarantees before adding machinery.
2. Propose one substantial path-level scope and its simpler model. Name mechanisms removed or necessarily added; obtain approval.
3. Add failing regression checks for confirmed gaps. Rework decisions, orchestration, dependencies, and file placement together.
4. Switch all affected callers and delete replaced implementations. Leave no permanent parallel paths.
5. Check preserved state, original operation identity, forbidden effects, interruption, and uncertain acceptance at changed boundaries.
6. Run required compiler, local, and documentation checks. Review implementation and test assertions separately; resolve confirmed findings and rerun affected checks.

A scope is complete when required behavior works, repeated rules have clear owners, replaced implementations are removed, and affected guarantees pass checks and required review.

Show removed dependencies, duplicate decisions, wrappers, or coordination mechanisms. Explain necessary additions. Moves, line counts, and passing tests alone do not prove simplification.

Customer callback outcomes are recorded in [Customers](customers.md). Configured subscribe binding is recorded in [Subscriptions](subscriptions.md). [Execution layers](../lat.md/architecture/boundaries.md#execution-layers) owns binding responsibilities.

Validation limits: the audit establishes source structure, not live-provider compatibility. Existing checks include native Jazz memory/SQLite and Stripe transport doubles. Keep compiler, local execution, browser, and live-provider evidence separate. External integrations require approval.

## Existing work owners

This record owns refactor coordination, not another copy of feature tasks.

- [Catalog](catalog.md)
- [Customers](customers.md)
- [Allowances](allowances.md)
- [Subscriptions](subscriptions.md), including purchase work
- [Stripe execution](stripeExecution.md)
- [Setup](setup.md)
- [Billing API](billingApi.md)

Use the [domain map](../lat.md/domain/domain.md#responsibility-map) and [financial map](../lat.md/interfaces/billingReads.md#financial-responsibilities) for agreed actions, including unimplemented targets. Their linked ledgers own implementation status.
