# Synza rework

Closed record of the ownership and composition rework. Maps, approvals, Git state, and checks below are historical evidence, not authorization for further changes.

## Contents

Use current Lat contracts for meaning. This inventory records historical scope.

- [Scope and status](#scope-and-status)
- [Core replacement map](#core-replacement-map)
- [Folder consolidation](#folder-consolidation)
- [Stripe replacement map](#stripe-replacement-map)
- [CLI replacement map](#cli-replacement-map)
- [Public compatibility matrix](#public-compatibility-matrix)
- [Other affected files](#other-affected-files)
- [Implementation gates](#implementation-gates)
- [Error audit evidence](#error-audit-evidence)
- [Validation evidence](#validation-evidence)

## Scope and status

The original scope preserved public APIs and stored data; recorded exceptions apply. [Application composition](../../lat.md/architecture/application.md) owns current contracts. This closed record is not the plan for the next refactor.

- [x] [done] Record the architecture proposal and replacement inventory.
- [x] [done] Refine the proposal with reusable application capabilities, model/contract separation, and an acyclic dependency graph. No consumer packages are added.
- [x] [done] Audit error classification and Cause handling; record the [proposed error architecture](../../lat.md/architecture/application.md#errors-and-recovery). No production error behavior is changed.
- [x] [done] Inventory public exports and operation acceptance/recovery groups. Source-derived signatures still require compiler verification during an approved implementation.
- [x] [done] Approve the full implementation and guarantee-based testing strategy. The documentation baseline is `2bf66833271b7484e31cca407115282ad57c969f`.
- [x] [done] Replace canonical core operations, validated facts, and complete transaction-local acceptance.
- [x] [done] Replace Stripe execution, verification, recovery, observations, and incoming-work composition.
- [x] [done] Compose instance capabilities through scoped Layers; adapt public, transport, Promise, and CLI entry points.
- [x] [done] Verify public compatibility, stored representation, import/build resolution, and focused operation guarantees. Complete implementation and separate test-quality reviews.
- [x] [done] Remove the redundant period UUID under [[allowances#Consumption ordering]] and regenerate the [[schema#Representation status#Embedded JSON encoding|fresh-store baseline]], superseding affected keep rules. `pnpm check`, 80 local tests, and separate implementation/test-quality reviews pass. Existing-store support is excluded.

Canonical modules and entry routing are in place. Local checks and required reviews pass. Live-provider integration and durable restart recovery remain unverified.

The baseline is `8a0e6ebcd84cd8d815a71b6241074f4c0cd77002`. Its tracked source trees contain 143 files: core 59, Stripe 77, CLI 7. Every file is assigned below.

Actions:

- **Facade:** retain the public package subpath and exports; route them to canonical code.
- **Keep:** preserve the canonical implementation or schema/generated contract.
- **Replace:** rebuild, merge, or redistribute implementation into the proposed targets.

Brace lists enumerate baseline members. Targets record the approved ownership map, not a fixed file template. Canonical modules divide related execution, evidence, and storage work without retaining old policy paths.

Application capability names do not require additional service files. Declarations and Layers stay with their owners under the [capability and model design](../../lat.md/architecture/application.md#application-capabilities).

Excluded:

- Dependency changes not required by the approved plan. Live-provider integration remains opt-in and requires separate approval.
- Polar implementation, multi-provider routing, new RPC/MCP transports, and invented provider parity.
- Schema migrations, changed billing rules, and parallel old/new policy implementations.

## Core replacement map

Paths are relative to `packages/synza/src/`. The 59 files comprise 13 facade locations, 4 kept files, and 42 replacements.

| Current files                                                                                                                                 | Proposed target                                                                                  | Action  |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------- |
| `{index.ts,effect.ts,client.ts,schema.ts}`                                                                                                    | Same public paths                                                                                | Facade  |
| `{catalog/index.ts,customer/index.ts,subscription/index.ts,entitlement/index.ts,billing/index.ts,error/index.ts,jazz/index.ts,http/index.ts}` | Same public subpaths                                                                             | Facade  |
| `setup/synza.plugin.ts`                                                                                                                       | Same public contract; assembly in `runtime/create.ts`                                            | Facade  |
| `jazz/{billing.schema.ts,billing.permissions.ts}`                                                                                             | Same native schema and denials                                                                   | Keep    |
| `jazz/billingTransaction.ts`                                                                                                                  | Same canonical acceptance/conflict helper                                                        | Keep    |
| `error/synzaError.ts`                                                                                                                         | Same public error identity; not the internal failure model                                       | Keep    |
| `setup/{createSynza.ts,synza.binding.ts}`                                                                                                     | `runtime/{create.ts,bind.ts}`                                                                    | Replace |
| `setup/synza.runtime.ts`                                                                                                                      | `runtime/admission.ts`                                                                           | Replace |
| `setup/synza.storage.ts`                                                                                                                      | `runtime/storage.ts`                                                                             | Replace |
| `setup/billingCompatibility.ts`                                                                                                               | `runtime/schemaCompatibility.ts`                                                                 | Replace |
| `customer/customer.ts`                                                                                                                        | `customers/{profile.ts,integration.ts}`; Customer entry exports profile helpers directly        | Replace |
| `customer/upsertCustomer.command.ts`                                                                                                          | `customers/setup.ts`                                                                             | Replace |
| `customer/deleteCustomer.command.ts`                                                                                                          | `customers/remove.ts`                                                                            | Replace |
| `customer/customerPortal.command.ts`                                                                                                          | `customers/portal.ts`                                                                            | Replace |
| `customer/freeDefaults.storage.ts`                                                                                                            | `customers/defaults.ts`                                                                          | Replace |
| `customer/customer.query.ts`                                                                                                                  | `customers/read.ts`                                                                              | Replace |
| `catalog/catalog.model.ts`                                                                                                                    | `catalog/{declarations.ts,versions.ts}`                                                          | Replace |
| `catalog/{catalog.service.ts,catalog.storage.ts}`                                                                                             | `catalog/versions.ts`                                                                            | Replace |
| `subscription/{purchase.model.ts,purchaseIntegration.model.ts}`                                                                               | `subscriptions/{select.ts,integration.ts}`; public shape adaptation in `subscriptions/public.ts` | Replace |
| `subscription/{purchase.policy.ts,purchaseAdmission.service.ts}`                                                                              | `subscriptions/{selection.ts,occupancy.ts,select.ts}`                                            | Replace |
| `subscription/purchase.storage.ts`                                                                                                            | `subscriptions/purchases.ts`                                                                     | Replace |
| `subscription/subscribe.service.ts`                                                                                                           | `subscriptions/select.ts`                                                                        | Replace |
| `subscription/{assignment.model.ts,assignment.storage.ts}`                                                                                    | `subscriptions/assignments.ts`                                                                   | Replace |
| `subscription/callbacks.service.ts`                                                                                                           | `customers/notify.ts`                                                                            | Replace |
| `entitlement/{renewal.model.ts,accounting.model.ts}`                                                                                          | `allowances/accounting.ts`                                                                       | Replace |
| `entitlement/{entitlement.tables.ts,entitlement.storage.ts}`                                                                                  | `allowances/evaluate.ts`; public shape adaptation in `allowances/promise.ts`                     | Replace |
| `entitlement/{entitlement.model.ts,entitlement.service.ts,entitlement.read.ts}`                                                               | `allowances/{check.ts,report.ts,accounting.ts}`                                                  | Replace |
| `entitlement/allowance.promise.ts`                                                                                                            | `allowances/promise.ts`                                                                          | Replace |
| `billing/billingRead.model.ts`                                                                                                                | `billing/views.ts`                                                                               | Replace |
| `billing/financial.query.ts`                                                                                                                  | `billing/read.ts`                                                                                | Replace |
| `billing/returnDestination.model.ts`                                                                                                          | `billing/returnDestinations.ts`                                                                  | Replace |
| `client/createSynzaClient.ts`                                                                                                                 | `transport/client.ts`                                                                            | Replace |
| `http/{billing.handler.ts,billing.contract.ts}`                                                                                               | `transport/{handler.ts,protocol.ts}`                                                             | Replace |
| `http/setupCustomer.service.ts`                                                                                                               | Application setup in `customers/setup.ts`                                                        | Replace |
| `jazz/quantity.ts`                                                                                                                            | `allowances/accounting.ts`                                                                       | Replace |
| `error/{billingStorageError.ts,billingOperationError.ts}`                                                                                     | `errors/public.ts`, `errors/operation.ts`; native classification at owning seams                 | Replace |
| `error/executePromise.ts`                                                                                                                     | `runtime/promise.ts`                                                                             | Replace |

`subscriptions/complete.ts` is an additional canonical target. It takes complete core acceptance from current subscription operations and billing decisions embedded in Stripe. It composes canonical assignment, accounting, and purchase staging.

Compatibility adaptation, where needed, stays in `compatibility/{catalog,customer,subscription,entitlement,http,plugin}.ts`. New internals use canonical exports, not these adapters.

Operation-owned failure types stay beside their capabilities. `errors/public.ts` shares safe public projection, not a universal internal taxonomy. `errors/operation.ts` preserves exported helper behavior; new internal recovery does not use that legacy classifier.

Meaning determines the shared modules: selection/occupancy, assignments, accounting, and versions serve multiple operations. Other private helpers stay with their operation. Destination policy serves trusted and HTTP calls; it is not transport-only logic.

`catalog/declarations.ts` owns the single factory/brand authority. All public entries and CLI validation use the same loaded authority. Internal decoded terms do not replace public declaration identity.

## Folder consolidation

Public facades live beside their canonical owners. Package subpaths remain unchanged; folder names do not create another billing implementation.

Paths below are relative to `packages/synza/src/`. This physical-path map supersedes the baseline facade locations, not the baseline export inventory.

| Previous path           | Canonical path           | Preserved public entry              |
| ----------------------- | ------------------------ | ----------------------------------- |
| `customer/index.ts`     | `customers/index.ts`     | `synza/customer`                    |
| `subscription/index.ts` | `subscriptions/index.ts` | `synza/subscription`                |
| `entitlement/index.ts`  | `allowances/index.ts`    | `synza/entitlement`                 |
| `http/index.ts`         | `transport/index.ts`     | `synza/http`                        |
| `error/index.ts`        | `errors/index.ts`        | `synza/error`                       |
| `error/synzaError.ts`   | `errors/synzaError.ts`   | One shared `SynzaError` constructor |

Remove emptied source folders, including Stripe's empty `webhook/`. Keep compatibility adapters, plugin contracts, runtime lifetime, purchase execution, and subscription reconciliation separate. Tests, fixtures, and generated data keep their locations and assertions.

Compiler, formatting, lint, Lat, all 79 local tests, CLI build/help, and Node loading of all 16 public entries passed. Implementation and test-preservation reviews found no meaningful issue. No FileSystem migration or billing behavior change is included.

The six moved files retain their staged bytes. Other source and test bodies retain their behavior and assertions; imports and one qualified contract link changed. Existing staged rework remains user-owned and unchanged. The consolidation is unstaged, with six untracked destination files.

## Stripe replacement map

Paths are relative to `packages/stripe/src/`. The 77 files comprise 3 facade locations, 7 kept schema/generated files, and 67 replacements.

| Current files                                                                                                        | Proposed target                                                                                   | Action  |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------- |
| `{index.ts,effect.ts,schema.ts}`                                                                                     | Same public paths                                                                                 | Facade  |
| `jazz/{stripe.schema.ts,stripe.permissions.ts}`                                                                      | Same native schema and denials                                                                    | Keep    |
| `jazz/managed-app/{schema.ts,jazz.generated.ts,jazz.permissions.json,jazz.app.json}`                                 | Same generation inputs and artifacts                                                              | Keep    |
| `jazz/managed-app/migrations/snapshots/20261203T120307-dcde05233e81.json`                                            | Same snapshot                                                                                     | Keep    |
| `setup/{stripe.plugin.ts,stripe.runtime.ts}`                                                                         | `runtime/{plugin.ts,prepare.ts}`                                                                  | Replace |
| `setup/stripe.processor.ts`                                                                                          | `webhooks/{run.ts,process.ts}`                                                                    | Replace |
| `customer/{customer.binding.ts,customer.storage.ts}`                                                                 | `customers/{association.ts,synchronize.ts,remove.ts}`; external occupancy in `purchases/state.ts` | Replace |
| `customer/syncStripeCustomer.command.ts`                                                                             | `customers/synchronize.ts`                                                                        | Replace |
| `customer/removeStripeCustomer.command.ts`                                                                           | `customers/remove.ts`                                                                             | Replace |
| `customer/customerPortal.command.ts`                                                                                 | `customers/portal.ts`                                                                             | Replace |
| `catalog/{preview.query.ts,publish.command.ts,publication.storage.ts,prepare.ts}`                                    | `catalog/publication.ts`                                                                          | Replace |
| `catalog/stripePriceTerms.provider.ts`                                                                               | `catalog/terms.ts`                                                                                | Replace |
| `catalog/reconcileRequest.command.ts`                                                                                | `catalog/recoverPublication.ts`                                                                   | Replace |
| `catalog/catalog.binding.ts`                                                                                         | `runtime/prepare.ts`                                                                              | Replace |
| `checkout/{purchase.service.ts,purchase.storage.ts}`                                                                 | `purchases/{startPaid.ts,state.ts,requests.ts}`                                                   | Replace |
| `checkout/evidence.provider.ts`                                                                                      | `purchases/verifyPaidStart.ts`                                                                    | Replace |
| `checkout/consumeCompletedNotification.ts`                                                                           | `webhooks/process.ts`; completion in `purchases/startPaid.ts`                                     | Replace |
| `subscription/directPurchase.service.ts`                                                                             | `purchases/startPaid.ts`                                                                          | Replace |
| `subscription/{paidPurchase.service.ts,paidTransition.provider.ts}`                                                  | `purchases/changeFuture.ts`; core acceptance in core `subscriptions/complete.ts`                  | Replace |
| `subscription/{paidPurchase.storage.ts,paidTransition.storage.ts}`                                                   | `purchases/{source.ts,requests.ts,changeFuture.ts}`                                               | Replace |
| `subscription/{upgradePurchase.service.ts,upgradeNotificationBinding.ts}`                                            | `purchases/upgrade.ts`; core acceptance in core `subscriptions/complete.ts`                       | Replace |
| `subscription/upgradeEvidence.provider.ts`                                                                           | `purchases/settlement.ts`                                                                         | Replace |
| `subscription/{evidence.provider.ts,invoiceEvidence.storage.ts}`                                                     | `purchases/settlement.ts`                                                                         | Replace |
| `subscription/terms.provider.ts`                                                                                     | `purchases/appliedTerms.ts`                                                                       | Replace |
| `subscription/{purchase.storage.ts,purchaseReader.storage.ts,subscriptionFacts.ts}`                                  | `purchases/{state.ts,source.ts,requests.ts}`                                                      | Replace |
| `subscription/observation.storage.ts`                                                                                | `subscriptions/observations.ts`                                                                   | Replace |
| `subscription/subscription.query.ts`                                                                                 | `subscriptions/read.ts`                                                                           | Replace |
| `subscription/{purchase.binding.ts,purchaseExecution.model.ts}`                                                      | `purchases/execute.ts`, `runtime/prepare.ts`                                                      | Replace |
| `subscription/subscribe.command.ts`                                                                                  | `subscriptions/public.ts`                                                                         | Replace |
| `subscription/reconciliation.service.ts`                                                                             | `subscriptions/reconcileService.ts`, `purchases/completeScheduled.ts`; lifecycle policy in core   | Replace |
| `subscription/scheduleReconciliation.service.ts`                                                                     | `subscriptions/reconcileSchedule.ts`; retirement/default policy in core                           | Replace |
| `subscription/{consumeLifecycleNotification.ts,consumeUpgradeNotification.ts,consumeScheduleNotification.ts}`        | `webhooks/process.ts`; operation work in reconciliation and upgrade modules                       | Replace |
| `invoice/{observation.provider.ts,projection.storage.ts,observation.service.ts,consumeNotification.ts}`              | `financial/invoices.ts`                                                                           | Replace |
| `invoice/continuation.provider.ts`                                                                                   | `financial/paymentContinuation.ts`                                                                | Replace |
| `payment-method/{paymentMethod.model.ts,observation.service.ts,consumeNotification.ts,customerOwnership.storage.ts}` | `financial/paymentMethods.ts`                                                                     | Replace |
| `billing/billing.read.ts`                                                                                            | `financial/read.ts`                                                                               | Replace |
| `internal/stripeClient.ts`                                                                                           | `provider/client.ts`                                                                              | Replace |
| `internal/stripeRequest.ts`                                                                                          | `provider/requestPolicy.ts`                                                                       | Replace |
| `internal/stripeDestination.ts`                                                                                      | `provider/scope.ts`                                                                               | Replace |
| `internal/stripeResource.ts`                                                                                         | `provider/resources.ts`                                                                           | Replace |
| `webhook/{webhook.ingress.ts,receiveEvent.ts}`                                                                       | `webhooks/receive.ts`                                                                             | Replace |
| `webhook/{webhook.storage.ts,processing.schema.ts,acceptance.ts,attempts.ts,discoverWebhookWork.ts}`                 | `webhooks/inbox.ts`                                                                               | Replace |
| `webhook/reconcileEvent.command.ts`                                                                                  | `webhooks/maintain.ts`                                                                            | Replace |
| `webhook/consumeInvoicePaid.ts`                                                                                      | `webhooks/process.ts`, `subscriptions/reconcileService.ts`                                        | Replace |
| `webhook/replayEvent.ts`                                                                                             | `webhooks/replay.ts`                                                                              | Replace |

`startPaid.ts`, `changeFuture.ts`, and `upgrade.ts` own complete provider operations. Scheduled-target completion, current-service reconciliation, and schedule-closure reconciliation establish different claims.

`settlement.ts` and `appliedTerms.ts` stay separate because payment and applied terms are distinct evidence. `requests.ts` owns sender/request mechanics, not transition policy. `webhooks/process.ts` dispatches and composes acceptance; it does not contain purchase verification or a generic workflow engine.

## CLI replacement map

Paths are relative to `packages/cli/src/`. All 7 files are implementation replacements, including rebuilt code at retained paths.

| Current files             | Proposed target                       | Action  |
| ------------------------- | ------------------------------------- | ------- |
| `{index.ts,cli.ts}`       | Same launch and command paths         | Replace |
| `configuration.ts`        | Same configuration/declaration loader | Replace |
| `{generate.ts,schema.ts}` | `generation.ts`                       | Replace |
| `publish.ts`              | Same complete publication command     | Replace |
| `replay.ts`               | Same development-delivery command     | Replace |

Preserve flags, defaults, configuration precedence, declaration identity, guarded output replacement, and scoped publication ownership. CLI does not start billing processing.

## Public compatibility matrix

Preserve every entry independently. This baseline inventory identifies runtime values (V) and type-only exports (T); linked source remains authoritative for overloads, generics, and inferred failures.

### Core package exports

All names below remain available through their existing subpaths. Canonical implementations may replace their internals; compatibility adapters retain old signatures and execution roles.

| Entry                | V                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | T                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `synza`              | `CatalogValidationError`, `feature`, `plan`, `SynzaError`, `createSynza`, `check`, `report`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `BillingInterval`, `FeatureInclusion`, `PlanDeclaration`, `ResetInterval`, `SynzaConfig`, `SynzaOptions`, `SynzaStoreConfig`, `Identify`, `IdentifyContext`, `CustomerIdentity`, `CheckInput`, `CheckResult`, `ReportInput`, `ReportResult`, `AllowanceTables`, `CustomerProfile`, `CustomerPortalInput`, `CustomerPortalResult`, `CustomerSummary`, `SubscriptionSummary`, `EntitlementSummary`, `GetCustomerInput`, `ListCustomersInput`, `ListFinancialInput`, `Page`, `InvoiceSummary`, `PaymentMethodSummary`, `PublicationTarget`                                                                                                                                                                              |
| `synza/client`       | `createSynzaClient`, `SynzaError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `SubscribeInput`, `CustomerPortalInput`, `SynzaClientOptions`, `CustomerPortalResult`, `SubscribeResult`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `synza/effect`       | `retainCatalogVersions`, `validateRetainedFeatures`, `validateCatalog`, `acceptReadyVersions`, `currentReadyVersions`, `CatalogReadinessError`, `selectReadyVersions`, `findCustomer`, `validateCustomerId`, `billingStorageErrorCode`, `PurchaseError`, `resolveDestinations`, `activateFreeAssignment`, `activatePaidAssignment`, `scheduleAssignment`, `activateScheduledAssignment`, `acceptAssignmentCoverage`, `terminateAssignment`, `clearFutureAssignment`, `retireScheduledAssignment`, `assignmentStateAt`, `billingTransaction`, `CustomerError`, `customerStorageError`, `isCustomerMetadata`, `deleteCustomer`, `upsertCustomer`, `ensureFreeDefaults`, `SynzaError`, `createSynza`, `check`, `report`, `reconcileAssignmentAllowances` | `CatalogTables`, `RetainedPlanVersion`, `PlanFields`, `PurchaseInput`, `SubscribeResult`, `AssignmentTables`, `SubscriptionTables`, `VerifiedAssignmentCoverage`, `VerifiedSourceCancellation`, `CustomerProfile`, `CustomerRow`, `CustomerTables`, `CustomerPortalInput`, `CustomerPortalResult`, `UpsertCustomerInput`, `SynzaConfig`, `SynzaOptions`, `SynzaStoreConfig`, `Identify`, `IdentifyContext`, `CustomerIdentity`, `CheckInput`, `CheckResult`, `ReportInput`, `ReportResult`, `AllowanceTables`, `CustomerSummary`, `SubscriptionSummary`, `EntitlementSummary`, `GetCustomerInput`, `ListCustomersInput`, `ListFinancialInput`, `Page`, `InvoiceSummary`, `PaymentMethodSummary`, `PublicationTarget` |
| `synza/schema`       | `billingTables`, `billingPermissions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `synza/catalog`      | `CatalogValidationError`, `CatalogReadinessError`, `feature`, `plan`, `validateCatalog`, `selectReadyVersions`, `evaluateCatalog`, `retainCatalogVersions`, `validateRetainedFeatures`, `acceptReadyVersions`, `currentReadyVersions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `CatalogEvaluation`, `BillingInterval`, `FeatureInclusion`, `PlanDeclaration`, `ResetInterval`, `RetainedPlanVersion`, `PlanFields`, `CatalogTables`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `synza/customer`     | `CustomerError`, `customerStorageError`, `isCustomerMetadata`, `findCustomer`, `validateCustomerId`, `upsertCustomer`, `ensureFreeDefaults`, `deleteCustomer`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `CustomerProfile`, `CustomerRow`, `CustomerTables`, `CustomerProvider`, `UpsertCustomerInput`, `CustomerPortalInput`, `CustomerPortalResult`, `CustomerSummary`, `SubscriptionSummary`, `EntitlementSummary`, `GetCustomerInput`, `ListCustomersInput`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `synza/subscription` | `PurchaseError`, `resolveDestinations`, `activateFreeAssignment`, `activatePaidAssignment`, `scheduleAssignment`, `activateScheduledAssignment`, `acceptAssignmentCoverage`, `terminateAssignment`, `clearFutureAssignment`, `retireScheduledAssignment`, `assignmentStateAt`, `notifySubscriptionChange`, `selectPaidPurchaseTransition`, `hasLiveScheduledAssignment`, `resolveCapturedSelection`, `subscribe`, `selectSubscription`, `readPurchase`, `derivePurchase`, `purchaseStore`, `insertPurchase`, `recordPurchaseOutcome`                                                                                                                                                                                                                  | `PurchaseInput`, `SubscribeResult`, `AssignmentTables`, `SubscriptionTables`, `VerifiedAssignmentCoverage`, `VerifiedSourceCancellation`, `SubscriptionCallbacks`, `PurchaseIntegration`, `PurchaseStore`, `PurchaseAssignmentFacts`, `PurchaseOperationFacts`, `PurchaseSelection`, `PurchaseDecision`, `PurchaseIntent`, `PurchaseSourceFacts`, `PurchaseVersion`, `PurchaseCoreTables`, `PurchaseRow`                                                                                                                                                                                                                                                                                                             |
| `synza/entitlement`  | `check`, `report`, `reconcileAssignmentAllowances`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `CheckInput`, `CheckResult`, `ReportInput`, `ReportResult`, `AllowanceTables`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `synza/billing`      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `Page`, `InvoiceSummary`, `PaymentMethodSummary`, `SubscriptionObservation`, `BillingReads`, `ListFinancialInput`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `synza/error`        | `SynzaError`, `billingStorageErrorCode`, `billingOperationError`, `executePromise`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `synza/jazz`         | `billingTables`, `billingPermissions`, `billingTransaction`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `synza/http`         | `validateBillingHttpOptions`, `makeBillingHandler`, `portalSchema`, `subscribeSchema`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `Identify`, `IdentifyContext`, `CustomerIdentity`, `BillingHttpHandler`, `BillingHttpOptions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `synza/plugin`       | `acquirePublicationStorage`, `resolveSynzaDefinition`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `PublicationTarget`, `BillingTable`, `BillingDefinitions`, `BillingApp`, `PreparedPayment`, `CatalogPublicationPreview`, `SynzaPlugin`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Evidence: [core export map](../../packages/synza/package.json), its referenced entry modules, and [declaration typing checks](../../packages/synza/test/declarations.typing.ts).

### Stripe package exports

Adapter entry points retain their own contracts. In particular, direct catalog failures must not become a blanket `SynzaError` projection.

| Entry                  | V                                                                                                                                                                       | T                                                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@synza/stripe`        | `stripePermissions`, `stripeTables`, `stripe`, `subscribe`, `reconcileWebhookEvent`, `replayStripeEvent`, `publishCatalog`, `previewCatalog`, `reconcileCatalogRequest` | `PublicationTables`, `SubscribeTables`, `WebhookReconciliationTables`, `SubscriptionCallbacks`, `SubscribeInput`, `SubscribeResult`                         |
| `@synza/stripe/effect` | `publishCatalog`, `previewCatalog`, `reconcileCatalogRequest`, `reconcileWebhookEvent`, `replayStripeEvent`, `currentReadyVersions`, `subscribe`                        | `WebhookReconciliationTables`, `PublicationTables`, `StripeCustomerTables`, `SubscribeTables`, `SubscriptionCallbacks`, `SubscribeInput`, `SubscribeResult` |
| `@synza/stripe/schema` | `stripeTables`, `stripePermissions`                                                                                                                                     | —                                                                                                                                                           |

Evidence: [Stripe export map](../../packages/stripe/package.json) and its referenced entry modules.

### Signature and execution compatibility

Preserve execution meaning, not only exported names. Internal tagged failures and validated models must remain behind the appropriate public adapters.

| Surface                    | Preserved contract                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Creation                   | Root `createSynza` is Promise creation; root `SynzaOptions` aliases Promise options. Effect creation requires caller scope. Preserve managed/supplied discrimination, shutdown registration, and owned/borrowed resources.                                                           |
| Configured instance        | `getCustomer`, `listCustomers`, `listInvoices`, `listPaymentMethods`, `check`, `report`, `upsertCustomer`, `deleteCustomer`, `subscribe`, `customerPortal`, `handler`; Promise creation also exposes `close`. Preserve literal Plan/Feature inference and bound Effect requirements. |
| Public shapes              | Preserve overloads, optional arguments, readonly collections, null meanings, `Date`, `bigint`, units, and declared errors. Client `SubscribeInput` is not server `PurchaseInput`.                                                                                                    |
| Direct commands            | Preserve admission/setup/callback distinctions from configured calls. Root direct `check/report(db,tables,input)` are Promises; Effect/entitlement entries are Effects.                                                                                                              |
| Transaction-local helpers  | Assignment, default, purchase, and accounting helpers keep supplied transactions and staging semantics. No hidden transaction, provider call, invented purchase identity, or new confirmation.                                                                                       |
| Synchronous APIs           | Declaration factories/validation, `validateCustomerId`, `resolveDestinations`, `assignmentStateAt`, `derivePurchase`, and `hasLiveScheduledAssignment` retain synchronous throw behavior.                                                                                            |
| Error identities           | Preserve constructors, tags where present, fields, pass-through identity, native direct-operation errors, exported classifier behavior, and inferred generic E. This includes integration-supplied failures, not only `SynzaError`.                                                  |
| Declarations               | One factory/brand authority, callable Feature overloads, literal IDs, freezing, and amount normalization. CLI preserves its shared declaration/validator graph.                                                                                                                      |
| Plugin                     | Existing `id/tables/payment`, optional `loadApp/catalog`, scoped `prepare`, prepared capabilities/processor/handler, and exactly-one-provider validation. No competing host plugin contract.                                                                                         |
| HTTP/client                | Preserve paths, identity/origin policy, automatic setup, encoding/status/error behavior, transport-versus-response failure, and no automatic browser mutation retries.                                                                                                               |
| Stripe direct entry points | Preserve SDK-client versus credential options, results, and native/inferred catalog errors. Subscribe, maintenance, and replay retain their current error boundaries.                                                                                                                |
| Stored facts               | Preserve table definitions, permissions, artifacts, record shapes, metadata correlation, frozen encoding, sender evidence, receipt states, and retry-origin interpretation under the owning schema/execution contracts.                                                              |

This inventory is source-derived, not a generated declaration snapshot. Compiler checks cover declaration inference, instance requirements, and selected native/generic failure channels. External consumers remain unknown.

### CLI compatibility

Keep the executable, input conventions, and generated exports. Publication has its own storage lifetime, not the configured billing runtime.

| Entry              | Preserved input and behavior                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Binary             | `synza` resolves to built `dist/index.mjs`; preserve help, version, and exit behavior.                                             |
| `generate`         | `--config=./billingOptions.ts`, `--output=./billingSchemas.ts`, `--yes=false`; preserve safe replacement and deterministic output. |
| `publish`          | Same config default, `--dry-run=false`, `--yes=false`; preserve preview, blocked-work checks, and confirmation.                    |
| `replay`           | Required `--event` and `--url`, `--yes=false`; preserve development/environment/credential restrictions.                           |
| Configuration      | Named `billingOptions`, then `billing`, then default; separate `publicationTarget`.                                                |
| Generated fragment | Exports `tables` and `permissions` using Jazz schema. Preserve defaults, nullability, relations, indexes, history, and denials.    |

## Other affected files

Review non-source references with the replacement map. Implementation approval includes affected routing, checks, documentation, and local guarantee tests.

| Area                                                | Required treatment                                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Root/package manifests and export maps              | Preserve public entries; update canonical routing only. No dependency change is assumed.             |
| Workspace catalog and lockfile                      | Keep unless a separately approved dependency change requires them.                                   |
| `tsconfig.json`, root and CLI `vite.config.mts`     | Update affected discovery/build references; verify compiler and runtime resolution separately.       |
| CLI `dist/index.mjs`                                | Regenerate through its build; do not hand-edit output.                                               |
| `packages/synza/test/declarations.typing.ts`        | Preserve inference and direct-helper contracts; update source references when approved.              |
| Managed app artifacts                               | Preserve representations and generation freshness. Keep snapshots and generated bindings together.   |
| Demo/auth/generated files                           | Retain unless resolution changes affect them. The demo is not billing verification evidence.         |
| `AGENTS.md`, `GLOSSARY.md`, Lat, `@lat` links, Todo | Update affected guidance and evidence links under their owners; do not duplicate business contracts. |

No runtime suites or fixtures were found in the audit; referenced `e2e` is absent. Consumers outside this checkout are not inventoried.

Tests belong under `packages/<package>/test`, including core, Stripe, and CLI. The agreed testing instruction is in `AGENTS.md`; no external integration is authorized.

## Implementation gates

Design and testing approval are complete. Preserve these acceptance conditions while implementing the approved scope.

- Approve concrete interfaces and this complete replacement map; refresh the map if scope changes.
- Verify that application capabilities are reusable without HTTP/UI state or consumer-specific authorization. Keep future web/RPC/MCP references out of implementation scope.
- Specify evidence, freshness checks, atomic write groups, and reentry for each operation family under the architecture proposal.
- Classify every public helper as canonical or adapted. Preserve supplied transactions, error behavior, structural types, and declaration identity.
- Inventory explicit and inferred public error types. Verify recovery distinctions and full Cause handling before public projection; preserve action-specific provider rejection rules.
- Confirm unchanged stored encodings, retained request reconstruction, and generation outputs.
- Follow the approved guarantee-based testing instruction and validation scope in `AGENTS.md`.
- Production implementation is explicitly approved; material scope or billing-rule changes still require approval.

Implementation is complete only when all entry points use canonical rules, operations, and acceptance. No independent old occupancy, transition, accounting, evidence-verification, or recovery path may remain.

Validation must distinguish compiler checks, runtime import/build checks, local execution, and approved provider integration. Cover conflict, uncertain acceptance, interruption, stale evidence, reentry, and forbidden effects at the operation boundary.

## Error audit evidence

The audit supports replacing internal errors, not changing public contracts or claiming that recovery is verified.

- [Legacy tagged-error classification](../../packages/synza/src/errors/operation.ts) retains exported helper behavior. Canonical operations use explicit native or operation-owned failure classification.
- [Webhook acceptance](../../packages/stripe/src/webhooks/inbox.ts) retains uncertain completion as a tagged internal failure. Public projection follows processor recovery decisions.
- A disposable probe with installed Effect 4.1.7 confirmed that a combined typed failure and cleanup defect remain separate in `runPromiseExit`. The [Promise bridge](../../packages/synza/src/runtime/promise.ts) now observes safe Cause classifications before preserving the public typed failure.
- [CLI generation cleanup](../../packages/cli/src/generation.ts) uses scoped ownership. Local tests verify primary and cleanup Causes together.
- Jazz and external references were inspected as source. Billing recovery, real cleanup failures, and provider integration were not executed.

## Validation evidence

The source audit and design walkthroughs are not runtime verification.

### Design-stage evidence

These results apply to the design and documentation work, not the replacement implementation.

- Baseline `pnpm check` passed with zero errors, zero warnings, and 15 informational Effect diagnostics.
- The replacement map matches all 143 tracked source files exactly, with no omissions, extra paths, or duplicate assignments.
- `pnpm exec lat check` and `git diff --check` passed. Lat reports an existing missing-init-version warning; no initialization was performed.
- Independent documentation review found no substantive issues. The reviewer used the supplied Git snapshot and validation results because its shell access was denied.
- Consumer-reuse refinement: Lat, whitespace, and 143-file coverage checks passed. Independent review found no substantive issues. Existing staged document entries remain unchanged.
- Error proposal and rename instruction: Lat, whitespace, and 143-file coverage checks passed; index blobs are unchanged. Independent review found no substantive issues.
- Acceptance/recovery and public-compatibility matrices passed Lat, whitespace, 143-file replacement coverage, and runtime/type-name inventory checks across all 16 package entries. Signature compatibility is not compiler-verified. Independent review found no acceptance or compatibility issue.
- The review questioned the test-placement note. It records the user's explicit `packages/<package>/test` requirement, not a new testing policy. No correction is required.
- Staged documents and the rename instruction changed externally during the matrix pass. No index writes were performed. New matrix edits remain unstaged.
- Testing-policy research is separate; no tests or testing instructions changed.
- No production code, tests, dependencies, or schema artifacts changed in this documentation scope. The rename instruction does not authorize executing `git mv`.

### Implementation evidence

These checks apply to canonical operations and compatibility boundaries. External provider behavior and durable restart recovery remain unverified.

- `pnpm check` passed: formatting, managed generation freshness, compiler, Effect diagnostics, lint, and Lat. Effect reports 23 informational diagnostics, with no errors or warnings. The existing Lat initialization warning remains.
- All 22 local suites passed: 79 runtime tests. Compiler-only checks cover declaration inference, instance service requirements, direct Customer errors, and generic integration failures.
- CLI build and built executable help passed. All 16 public package entries loaded through Node from the consuming CLI package without initialization.
- All 16 baseline package entries retain their runtime and type names. Canonical completion, coverage decisions, and safe public projection add named integration APIs; no baseline name was removed.
- The 11 kept acceptance, public error, schema, permission, and generated files are byte-identical to the implementation baseline. Managed generation freshness passed.
- Independent core/runtime/CLI, Stripe, and test-quality reviews found no remaining meaningful issue after corrections and fresh passes.
- The index remains empty. All implementation files are unstaged or untracked; no index writes or commits were performed.
