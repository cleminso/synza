# Implementation checklist

Choose the capability in scope. The groups show ownership, not implementation order. [Lat](../lat.md/lat.md) defines the required behavior.

## Contents

- [Business capabilities](#business-capabilities)
- [Integration capabilities](#integration-capabilities)
- [Work method](#work-method)

## Business capabilities

### Catalog

[Internal publication](../packages/synza/src/catalog/publication.ts) · [Offer selection](../packages/synza/src/catalog/selection.ts) · [Stripe adapter](../packages/stripe/src/catalog/provider.ts)

- [x] [Declaration validation and identifier inference](../lat.md/domain/catalog.md#validate-declarations)
- [x] Reuse [commercial versions](../lat.md/domain/catalog.md#plan-versions) by canonical hash. Keep per-Plan numbering. Exclude default and quantity policies. Remove publication activity from acceptance.
- [x] [Select exact offers](../lat.md/domain/catalog.md#purchase-selection) without scanning history. Apply current host policies. Check readiness per billing choice.
- [x] Preview without catalog writes and recheck terms after approval.
- [x] Report [preview and publication results](../lat.md/journeys/publishCatalog.md#handle-partial-results-and-retry) per choice.
- [x] [Publish and reuse Free Plans without Stripe](../lat.md/journeys/publishCatalog.md#publish-offers).
- [x] Move provider restrictions and execution into the integration. Reuse [compatible Stripe Prices](../lat.md/interfaces/stripe.md#catalog-publication) across versions. Avoid unconditional [name updates](../lat.md/interfaces/stripe.md#display-metadata).
- [x] [Preserve accepted mappings across partial publication and competing publishers](../lat.md/architecture/catalogPublication.md#continuation-and-concurrency).
- [x] Public integration: resolve [shared publication configuration](../lat.md/interfaces/runtime.md#catalog-publication-configuration) without starting the server.
- [x] [Prepare hashes](../packages/synza/src/catalog/versions.ts) once per configuration and look up one matching version.
- Finding a compatible Price for a missing choice still reads Plan history.
- [Subscriptions](#subscriptions) owns assigned cycle eligibility.
- [ ] Verify Catalog behavior across integrations.
  - [ ] Verify [CLI push](#cli).
  - [ ] Verify paid publication, interrupted requests, and competing publishers against live Stripe.

### Customers

[Save and Delete](../packages/synza/src/customer/operations.ts) · [Get and List](../packages/synza/src/customer/read.ts) · [Stripe adapter](../packages/stripe/src/customer/provider.ts)

- [x] [Create and update profiles without overwriting omitted fields](../lat.md/domain/customer.md#create-or-update-a-customer).
- [x] Return the [accepted profile](../lat.md/domain/customer.md#create-or-update-a-customer) on both APIs without a summary read, even across concurrent saves.
- [x] Apply [HTTP Purchase admission and profile refresh](../packages/synza/src/purchase/operations.ts) in preparation.
- [ ] Check whether Stripe `customer.updated` needs observations beyond [payment preference](../lat.md/interfaces/webhook.md#supported-events). Record the evidence or confirm none. This provider event does not edit the host profile or trigger [host notifications](#host-notifications).
- [x] [Synchronize on request and reuse the accepted Stripe association](../lat.md/domain/customer.md#synchronize-with-stripe).
- [x] Enforce [exclusive association](../lat.md/architecture/customerLifecycle.md#provider-association).
- [x] Require `stripeCustomerId` in [Jazz storage](../packages/stripe/src/jazz/stripe.schema.ts) and reject blank IDs. Remove profile snapshots and opposite-direction lookups on reuse. Keep financial attribution checks.
- [x] Delete unlinked Customers in one transaction.
- [x] [Filter and page Customers](../lat.md/domain/customer.md#list-customers) and batch allowances. Exact totals still read all matching IDs.
- [x] Store [saved method observations](../lat.md/domain/customer.md#observe-saved-payment-methods) and one Customer preference with independent timestamps in the [Stripe schema](../lat.md/data-model.md#provider-records).
- [x] [Delete owned records after confirmed provider cleanup](../lat.md/domain/customer.md#delete-a-customer).
- [x] Public integration for Customer and Payment Method operations
  - [x] Bind the Stripe adapter to Customer operations in the [runtime](#application-setup-and-runtime).
  - [x] Expose `upsertCustomer`, `getCustomer`, `listCustomers`, and `deleteCustomer` through both server APIs.
  - [x] Expose [listPaymentMethods](../packages/synza/src/payment-method/list.ts) on both server APIs. Derive [isDefault](../lat.md/domain/customer.md#list-payment-methods) on read.
  - [Customer integration](#customer-integration) owns Free defaults and Subscription summaries.
- [x] Report `OUTCOME_UNKNOWN` after a lost Save response without a confirmation read.
- [x] Retain [private causes](../lat.md/architecture/boundaries.md#failures-and-diagnostics) without exposing Stripe errors in JSON.
- [ ] [Verification](../lat.md/architecture/customerLifecycle.md#verification)
  - [ ] Verify late notifications cannot recreate a deleted Customer or affect its replacement.
  - [ ] Verify synchronization and deletion against live Stripe.

### Subscriptions

The [Subscription contract](../lat.md/domain/subscription.md) is not implemented.

Integrate [Stripe](#stripe), [webhooks](#webhook-processing) and [Activity](#activity) with each operation.

- [ ] Implement and verify [command decisions](../lat.md/domain/subscription.md#subscription-command-decisions), consent, billing cycles, defaults and currency changes.
  - [ ] Check [cycle eligibility](../lat.md/domain/subscription.md#change-the-billing-cycle) on the assigned Plan version.
  - [ ] Route [paid Start](../lat.md/interfaces/stripe.md#payment-route-selection) to Direct or Checkout.
  - [ ] [Correlate selections, payments and provider resources](../lat.md/interfaces/stripe.md#operation-identity-and-correlation).
  - [ ] [Execute changes and verify applied terms](../lat.md/interfaces/stripe.md#subscription-operations).
  - [ ] [Recover uncertain requests without repeating charges](../lat.md/interfaces/stripe.md#remote-execution-and-local-acceptance).
- [ ] Record Free default activation. Verify [Subscription activity](../lat.md/domain/activity.md#activity-kinds), including cycle application and no commercial occurrence for abandonment alone.
- [ ] Preserve [original selection references](../lat.md/interfaces/stripe.md#operation-identity-and-correlation) across replacement. Verify delayed payments cannot activate a successor or reopen closed work.
- [ ] Verify [Direct Start](../lat.md/interfaces/stripe.md#payment-route-selection) confirmation, authentication and [finalization errors](../lat.md/domain/subscription.md#subscription-results). Keep hosted navigation without a representable total. Replace [attempt and Charge heuristics](../packages/stripe/src/invoice/payment.ts) with [current payment evidence](../lat.md/interfaces/stripe.md#invoice-evidence).
- [ ] Route [events](../lat.md/interfaces/webhook.md#supported-events) for Direct and Checkout Start, immediate upgrades, assignment lifecycle, schedules and applicable Invoices to Subscription operations. Verify lifecycle and schedule evidence outside Jazz retries.
  - [ ] Resolve [Invoice payment attribution](../lat.md/interfaces/stripe.md#invoice-evidence) and [diagnose blocked collection](../lat.md/interfaces/webhook.md#failure-results). Do not complete a delivery while required payment or lifecycle work remains unresolved, even if the [Invoice projection](#invoices) succeeds.
  - [ ] Use [shared receipt processing](../packages/stripe/src/webhook/processing.ts) to accept activation, grants, accounting and completion atomically. Verify [overlapping and out-of-order deliveries](../lat.md/architecture/webhookProcessing.md#acceptance-scenarios) against command retries. Preserve spent balances and successor assignments.
- [ ] Verify [access and accounting](../lat.md/journeys/selectPlan.md) through activation, trial, renewal, restriction, restoration, replacement and termination.
- [ ] Verify [uncertain outcomes](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes) across competing requests, lost responses, Customer ID reuse and stale deliveries. Check financial obligations, activity and remaining balances.

**Stripe verification.** Check these questions against the [configured version](../lat.md/interfaces/stripe.md#integration-scope-and-api-version) before claiming support. Sandbox checks require approval.

- [ ] Does a pending upgrade preserve period-end or explicit cancellation through failure, expiry and application? Can an immediate upgrade preserve an existing Schedule?
- [ ] Can End supersede a scheduled Change at the intended cutoff? Can it coexist with an unresolved upgrade, including concurrent payment or a cycle change? Do not add coordination solely for this case.
- [ ] Which Direct and Checkout refusals exclude a later obligation? How does each handle an external currency conflict?
- [ ] Which references prove payment attribution or Schedule ownership after interruption? When must an operator investigate?
- [ ] Verify [billing anchors, credits and charges](../lat.md/domain/subscription.md#change-charging) for supported billing modes.

#### Command integration

Use the Purchase [input](../packages/synza/src/purchase/input.ts) and [response](../packages/synza/src/purchase/response.ts) as implementation examples only. Subscription decisions and results differ.

- [ ] Define request and response schemas for `subscribe`, `cancel` and `resume` from [Subscription command decisions](../lat.md/domain/subscription.md#subscription-command-decisions) and [Subscription results](../lat.md/domain/subscription.md#subscription-results).
- [ ] Bind shared operations to [Promise and Effect](../packages/synza/src/setup/createSynza.ts) and [explicit HTTP routes](../packages/synza/src/api/http.ts). Keep trusted Customer IDs separate from [HTTP identification](../lat.md/interfaces/billingApi.md#customer-resolution). Reuse [HTTP controls](../lat.md/architecture/authorization.md#http-controls), strict input validation and [destination approval](../lat.md/interfaces/billingApi.md#return-destinations). Isolate callback input and reauthorize stored destinations.
- [ ] Validate [public results](../lat.md/interfaces/billingApi.md#shared-representations) with the [provider's action schema](../packages/synza/src/provider.ts). Use [shared errors](../lat.md/interfaces/billingApi.md#shared-errors) without repeating billing.
- [ ] Verify [server API parity](../lat.md/interfaces/billingApi.md#execution-surfaces), catalog and action inference, and HTTP results. Check denied equivalent transitions and [profile refresh without creation on Cancel and Resume](../lat.md/domain/customer.md#identify-http-requests). [HTTP and browser SDK](#http-and-browser-sdk) owns browser implementation and verification.

#### Customer integration

- [ ] Use one Subscription activation path for explicit Starts, [initial Free defaults](../lat.md/domain/customer.md#free-defaults) and [verified termination fallback](../lat.md/domain/subscription.md#cancel-and-move-to-free). Verify explicit Free precedence and continued Free access during incomplete paid Starts.
- [ ] Integrate activation at creation in `saveProfile`, shared by [Save](../packages/synza/src/customer/operations.ts) and [HTTP Purchase](../packages/synza/src/purchase/operations.ts). Use the same path for HTTP Start and Portal first use. Accept [Customer, assignments, allocations and activity together](../lat.md/architecture/customerLifecycle.md#save-acceptance). Verify competing creation and rollback through Save and HTTP. Profile refresh must not grant or refill access.
- [ ] Expose [SubscriptionSummary](../lat.md/domain/customer.md#customer-summaries) on [Get and List](../packages/synza/src/customer/read.ts). Batch by page. Compare filtered and unfiltered reads before and after integration. Keep Save profile-only. See [Host notifications](#host-notifications) for setup dispatch.

#### Host notifications

- [ ] Extend the [payload map and registration](../packages/synza/src/notifications.ts) with [`customer.updated`](../lat.md/interfaces/webhook.md#customerupdated). Reuse `SubscriptionSummary` from [Customer integration](#customer-integration). Verify named payload types and wildcard narrowing by `event.name`.
- [ ] Use [shared dispatch](../packages/synza/src/setup/context.ts) after [qualifying lifecycle acceptance](../lat.md/interfaces/webhook.md#when-handlers-run) from trusted calls, HTTP commands and provider webhooks. Verify one setup dispatch for one or more initial defaults before optional provider synchronization, none for profile refresh.
- [ ] Read current local summaries only for a matching named or wildcard handler. Verify [enrichment](../lat.md/interfaces/webhook.md#handler-execution) skips a missing Customer, returns `[]` for no subscriptions and isolates read failures.
- [ ] Verify independent [`invoice.updated` and `customer.updated` dispatch from one operation](../lat.md/interfaces/webhook.md#handler-examples). A failure in either dispatch must not suppress the other or change accepted billing. Check no-op and replay suppression.
- [ ] Verify [accepted cleanup](../lat.md/interfaces/webhook.md#handler-execution) still notifies after the dependent continuation succeeds or fails, never between required provider steps.

#### Entitlement integration

- [ ] Accept [exactly one allocation per applicable included Feature](../lat.md/domain/entitlement.md#grant-allocations) atomically with Subscription activation. Verify once-only activation across competing commands, notifications, retries and lost acceptance confirmations.
- [ ] Implement [allowance changes](../lat.md/domain/entitlement.md#handle-subscription-changes). Verify consumption and reset anchors survive renewal, restoration, Resume and billing-cycle changes. Check [Fresh replacement](../lat.md/domain/subscription.md#replacement-allowances) and [termination accounting](../lat.md/domain/subscription.md#cancel-and-move-to-free).
- [ ] Verify [Report ordering](../lat.md/architecture/allowance.md#reset-and-lifecycle-ordering) against concurrent activation, replacement, restriction and termination with [independent Jazz clients](../packages/stripe/test/entitlement/authority.test.ts).
- [ ] Once grant integrity is verified, remove recurring commercial term reconstruction from [allowance evaluation](../packages/synza/src/entitlement/allocations.ts).
- [ ] Assess whether Subscription storage needs immutable [reset terms](../lat.md/domain/entitlement.md#reset-recurring-allowances). This design choice is open.
- [ ] Exclude [ended allocations](../lat.md/architecture/storage.md#accounting-query-constraints) during retrieval without hiding missing sources. Compare Check and Get reads before and after the change.

### One-time purchases

[Internal operations](../packages/synza/src/purchase/operations.ts) · [Stripe adapter](../packages/stripe/src/purchase/provider.ts) · [Webhook processing](../packages/stripe/src/webhook/processing.ts)

- [x] [Purchase identification](../lat.md/domain/purchase.md#buy-a-plan) by Plan, optional Customer-scoped `requestId` or Purchase ID. Concurrent submissions and definitive failures preserve the binding.
- [x] [Quantity admission](../lat.md/domain/catalog.md#set-prices-and-billing-cycles), exact totals, [atomic grants](../lat.md/domain/purchase.md#accept-payment) and [retained quantity](../lat.md/domain/activity.md#activity-kinds).
- [x] Direct, hosted and server-only unattended payment paths.
- [x] Resolve [payment preferences](../lat.md/domain/purchase.md#payment-interaction) through [Stripe](../packages/stripe/src/payment-method/route.ts) independently of display. Preserve the original payment on continuation. [Replacement consent and preparation](../lat.md/domain/purchase.md#host-responsibilities) remain host responsibilities.
- [x] [Stripe settlement evidence](../lat.md/interfaces/stripe.md#purchase-payments), [signed deliveries](#webhook-processing) and [bounded reconciliation](../lat.md/domain/purchase.md#handle-uncertain-payment).
- [x] Promise and Effect commands, [local lookup and history](../lat.md/domain/purchase.md#read-purchases) and [HTTP Purchase authorization](#http-and-browser-sdk).
- [ ] Reassess which facts need a consistent snapshot during initial Purchase preparation and which must be rechecked at [binding acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance). Do not substitute ordinary reads just to reduce transaction counts.
- [ ] Reassess why an [unavailable unattended payment](../lat.md/domain/purchase.md#payment-interaction) persists both the Purchase and Stripe binding without `requestId`. Check what continuation requires.
- [x] Resolve [payment bindings](../lat.md/interfaces/stripe.md#operation-identity-and-correlation) before discovery. Use [sufficient snapshots](../lat.md/interfaces/stripe.md#purchase-payments) and recheck reverse references at acceptance.
- [x] Exclude verified [Invoice-generated Intents](../lat.md/interfaces/stripe.md#operation-identity-and-correlation) from Purchases.
- [x] Recover a lost Checkout response by looking up the Session by PaymentIntent.
- [ ] Verification
  - [ ] Verify competing first claims across separate Jazz backends.
  - [ ] Verify live Stripe payment and recovery.

### Entitlements and usage

[Allocations](../packages/synza/src/entitlement/allocations.ts) · [Internal Check and Report](../packages/synza/src/entitlement/usage.ts) · [Period evaluation](../packages/synza/src/entitlement/period.ts)

- [x] [Source eligibility, exact combined balances, and spending order](../lat.md/domain/entitlement.md#combine-subscription-and-purchased-units)
- [x] Trust accepted Purchase limits without inclusion reads. Grant [once per included Feature](../lat.md/domain/entitlement.md#grant-allocations) across command and webhook settlement.
- [Subscription lifecycle integration](#entitlement-integration) remains pending. Retrieval still includes ended allocations. Filtering by current assignment IDs hides missing sources.
- [x] [Boolean and metered access checks without consumption](../lat.md/domain/entitlement.md#check-feature-access)
- [x] [Boolean reports and all-or-nothing deductions](../lat.md/domain/entitlement.md#report-access-or-usage)
- [x] [Recurring period evaluation on Check and reset with Report](../lat.md/domain/entitlement.md#reset-recurring-allowances)
- [x] Public integration: expose `check` and `report` through both [server APIs](../lat.md/interfaces/billingApi.md#execution-surfaces).

### Invoices

The [projection](../packages/stripe/src/invoice/provider.ts) accepts finalized summaries. See [Subscriptions](#subscriptions) for pending Subscription payment and lifecycle work and [Host notifications](#host-notifications) for combined dispatch.

- [x] Synchronize [finalized observations](../lat.md/domain/invoice.md#synchronize-invoice-observations) in order and isolate Customers.
- [x] Remove draft routes, deletion writes and Invoice terminal lookups. Preserve [Payment Method detachment](../lat.md/architecture/webhookProcessing.md#retention-and-removal).
- [x] Expose [listInvoices](../lat.md/domain/invoice.md#list-invoices) on both server APIs. Filter before counting and paging. Bound the query to remaining rows and return the requested limit.
- [x] Dispatch [invoice.updated](../lat.md/interfaces/webhook.md#invoiceupdated) through [shared handlers](#webhook-processing).
- [ ] Verify [upgrade preservation](../lat.md/interfaces/runtime.md#upgrade-preservation) on persisted stores: exclude old drafts, preserve finalized summaries without timestamps and retain historical receipts.
- [ ] Verify [Invoice evidence](../lat.md/interfaces/stripe.md#invoice-evidence), InvoicePayment attribution and webhook redelivery against live Stripe.

### Activity

- [x] Record [Customer creation and deletion](#customers).
- [x] Record [Purchase acceptance](#one-time-purchases) once across replay.
- [Subscriptions](#subscriptions) owns remaining [Activity capture](../lat.md/domain/activity.md#activity-kinds).
- [x] [Retain creation, activation, and deletion records under the original native Customer ID](../lat.md/domain/activity.md#retention-and-deletion).
- [ ] [Define inspection filters, ordering, and pagination](../lat.md/domain/activity.md#activity-inspection).
- [ ] [Define metric populations, sources, and windows](../lat.md/domain/activity.md#activity-metrics).
- [ ] Host integration: provide authorized server-side inspection of retained activity and metrics.
  - No method signatures are selected.
- [ ] Verification
  - [ ] Verify historical details and isolation after public ID reuse.
  - [ ] Verify inspection reports missing coverage instead of zero.

## Integration capabilities

### Application setup and runtime

[createSynza](../packages/synza/src/setup/createSynza.ts) binds the Promise and scoped Effect APIs to one application per instance. [Stripe](../packages/stripe/src/index.ts) implements the [provider contract](../packages/synza/src/provider.ts). Its [schema](../packages/stripe/src/schema.ts) combines billing and Stripe definitions.

- [x] [Validate Stripe and storage settings](../lat.md/interfaces/runtime.md#application-configuration).
- [x] [Share startup and readiness across calls](../lat.md/interfaces/runtime.md#runtime-lifetime).
- [x] Stop new calls, finish active work, and release owned resources on shutdown.
- [x] [Publication through the serving Memory instance](../lat.md/interfaces/runtime.md#catalog-publication-configuration)
- [x] Public integration
  - [x] Resolve Plan declarations, configuration defaults, and `basePath` through `createSynza`.
  - [x] Bind shared operations to the [Promise and Effect APIs](../lat.md/interfaces/billingApi.md#execution-surfaces).
  - [x] Expose `ready()`, `close()`, and Effect scope cleanup.
- [ ] Verification
  - [ ] Verify concurrent startup, cancellation, and shutdown in both storage modes.
  - Distribution build compatibility remains unverified for [package entry points](../lat.md/interfaces/runtime.md#package-integration-interfaces).

### Storage

- [x] Reject missing storage, missing SQLite paths, and conflicting Remote credentials in [configuration](#application-setup-and-runtime).
- [x] [Open Synza-managed stores](../lat.md/architecture/storage.md#store-options)
  - [x] Memory
  - [x] SQLite
  - [x] Remote configuration and acquisition path. No live verification.
- [x] [Use host-managed Jazz without closing it](../lat.md/architecture/storage.md#storage-modes). `load()` supplies `{ jazz, app }` directly or by Promise.
- [ ] [Billing data permissions](../lat.md/architecture/authorization.md#native-data-access)
- [x] [Check billing definitions and store readiness](../lat.md/interfaces/runtime.md#storage-support-and-compatibility).
- [x] Keep one [initial snapshot](../lat.md/data-model.md#record-structure) each for Core and Stripe. Use fresh stores for this pre-release baseline. It does not migrate earlier development stores.
- [ ] [Preserve accepted state and unfinished work across upgrades](../lat.md/interfaces/runtime.md#upgrade-preservation).
- [x] Retry confirmed [transaction conflicts](../packages/synza/src/jazz/billingTransaction.ts) with fresh allowance facts.
- [ ] Public integration: require [authority acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance) before reporting success.
- [ ] Verification
  - [ ] Verify native access denials and upgrade preservation.
  - [ ] Review [accounting and provider query plans](../lat.md/architecture/storage.md#accounting-query-constraints).
  - [ ] Check [Customer operations](#customers) on SQLite.
  - [ ] Check Plan version retention and Customer operations on Remote.

### Stripe

[Stripe tables](../packages/stripe/src/jazz/stripe.schema.ts) belong to the integration. [Catalog](#catalog), [Customers](#customers), and [One-time purchases](#one-time-purchases) own their adapter work.

- [Subscriptions](#subscriptions) owns Start, correlation, changes and recovery.
- [x] Keep [display observations](../packages/stripe/src/payment-method/methods.ts) separate from Checkout, authentication and [payment evidence](../lat.md/interfaces/stripe.md#operation-identity-and-correlation).
- [ ] Support [independent preparation](../lat.md/domain/purchase.md#payment-interaction) through a hosted flow for the linked Customer.
- [ ] Identify any billing operation that needs general Stripe Charge observations beyond [supported events](../lat.md/interfaces/webhook.md#supported-events). Record the missing evidence and owning operation, or confirm none. Do not add event routes without approval.
- [ ] [Create independent portal sessions for the verified Customer](../lat.md/interfaces/stripe.md#billing-portal).
- [ ] Public integration
  - [x] Bind the [configured client and webhook secret](../lat.md/interfaces/stripe.md#integration-scope-and-api-version) to the runtime.
  - [ ] Expose [customerPortal](../lat.md/journeys/openCustomerPortal.md) through both server APIs and the browser command.
- [ ] Verification
  - [ ] Verify [portal authorization, return URLs, and independent retries](../lat.md/journeys/openCustomerPortal.md#acceptance-scenarios) through public calls.
  - [ ] Verify [Portal preparation](../lat.md/interfaces/stripe.md#billing-portal) without a Subscription or Purchase. Can a Customer add a first card or replace the default? Does the flow prepare it for off-session use? Check mandate requirements and access without exposing Stripe IDs.
  - [ ] Verify initial payment without fixing a renewal preference. Check Checkout defaults and Portal replacements with and without a Subscription override.
  - [ ] Verify [Customer preference and instrument snapshots](../lat.md/interfaces/stripe.md#customer-synchronization) for Portal changes and automatic card updates against Stripe.
  - [ ] Verify subscription routing, recovery, and portal sessions against live Stripe.

### HTTP and browser SDK

- [x] [Validate approved origins, relative paths, and loopback HTTP](../packages/synza/src/api/destinations.ts).
- [x] Apply [return policy](../lat.md/interfaces/billingApi.md#return-destinations) before writes and when reusing links.
- [x] Enforce [request origin and cookie controls](../lat.md/architecture/authorization.md#http-controls).
- [x] [Identify and authorize HTTP Purchase before Customer writes](../lat.md/interfaces/billingApi.md#customer-resolution). See [Command integration](#command-integration) for Subscriptions.
- [x] Isolate [Purchase input](../packages/synza/src/purchase/input.ts) from `identify`. Validate [public results](../packages/synza/src/purchase/response.ts) with the provider's action schema.
- [x] [Initialize only admitted new Purchases and refresh existing profiles on continuation](../lat.md/domain/customer.md#identify-http-requests).
- [ ] Public integration
  - [x] Mount [billing.handler](../lat.md/interfaces/billingApi.md#client-commands) at the configured root.
  - [ ] Provide [createSynzaClient](../lat.md/interfaces/billingApi.md#client-commands) with typed commands, root validation and credentialed native `fetch`. Keep Effect, Jazz and server initialization out of the browser runtime.
  - [ ] Distinguish transport failures from invalid responses without retrying mutations.
  - [x] Share [runtime-independent errors](../packages/synza/src/api/publicError.ts) across server APIs and HTTP.
  - [ ] Decode [public errors](../lat.md/interfaces/billingApi.md#shared-errors) in the SDK.
- [ ] Verification
  - [ ] Verify browser requests, cookie behavior, type-only catalog inference and absence of server runtime dependencies.

### Webhook processing

[Internal Stripe event dispatch](../packages/stripe/src/webhook/events.ts) handles purchases, Customer preferences, instrument events and [Invoice observations](#invoices).

- [x] [Accept completion](../packages/stripe/src/webhook/processing.ts) with required effects, without claims or new failure Activity.
- [x] Preserve [operator diagnostics](../lat.md/architecture/webhookProcessing.md#operator-diagnostics) in existing outcome writes. Keep the first [bounded snapshot](../packages/stripe/src/webhook/diagnostics.ts) and count recorded outcomes, not deliveries.
- [x] Apply [acknowledgment rules](../lat.md/interfaces/webhook.md#duplicates-ordering-and-retries) to verified Invoice cancellations, unresolved payments and unknown Invoice owners.
- [x] Accept [signed purchase deliveries](../lat.md/architecture/webhookProcessing.md#delivery-verification) in the internal handler.
- [x] [Process purchase redeliveries](../lat.md/architecture/webhookProcessing.md#processing-protocol) without repeating grants.
- [x] Keep [missing Invoice relationships](../lat.md/interfaces/stripe.md#invoice-evidence) unresolved. Ambiguous financial events cannot complete as display-only.
- [x] Observe [Customer preferences and instruments](../lat.md/interfaces/webhook.md#supported-events) without Stripe reads. Apply event timestamps, ignore unassociated display updates and retain [detachment receipts](../lat.md/architecture/webhookProcessing.md#retention-and-removal).
- [Subscriptions](#subscriptions) owns remaining [event routing](../lat.md/interfaces/webhook.md#supported-events).
- [ ] [Authenticate and retain hosted deliveries](../lat.md/interfaces/webhookDelivery.md#stored-delivery-authentication).
- [ ] [Track delivery attempts and replay results](../lat.md/interfaces/webhookDelivery.md#delivery-results-and-replay).
- [x] Public integration for raw ingress and Invoice callbacks
  - [x] Process the raw request through the [webhook route](../lat.md/interfaces/webhook.md#webhook-route) before acknowledging delivery.
  - [x] Register `invoice.updated` and `*`. [Notify after acceptance](../packages/synza/src/notifications.ts) independently of HTTP success. [Handler execution](../lat.md/interfaces/webhook.md#handler-execution) delays acknowledgment, not acceptance. A completed duplicate returns without waiting for the original callbacks.
  - See [Host notifications](#host-notifications) for `customer.updated` and combined dispatch.
- [x] Reject invalid signatures and foreign destinations before receipt creation or Stripe reads.
- [x] Reject malformed Customer preferences and Payment Methods with HTTP 400. Retain `INVALID_EVIDENCE` without exposing rejected values.
- [x] Skip Stripe requests on redelivery of processed events.
- [x] Clear diagnostics on resolution despite late failures. Distinguish unknown acceptance from rejection.
- [ ] Verification
  - [ ] Verify rejection and uncertain completion through HTTP.
  - [ ] Verify [relay authentication and replay](../lat.md/interfaces/webhookDelivery.md#transport-scenarios).

Initial Payment Method coverage is best effort. Assess provider mutations only for operations that require them.

### CLI

- [ ] [Load project configuration and protect existing files](../lat.md/interfaces/cli.md#configuration-and-files).
- [ ] [Limit `--yes` to the selected command and mode](../lat.md/interfaces/cli.md#non-interactive-approval).
- [ ] [Public commands](../lat.md/interfaces/cli.md#commands)
  - [ ] `init`
  - [ ] [`generate`](../lat.md/interfaces/cli.md#host-managed-generation)
  - [ ] `status`
  - [ ] [`push`](../lat.md/interfaces/cli.md#storage-authorization-and-preview)
  - [ ] [`listen` and child commands](../lat.md/interfaces/cli.md#listener-configuration)
  - [ ] `listen enable` and `listen disable`
  - [ ] `listen retry`
  - [ ] [`replay`](../lat.md/interfaces/webhookDelivery.md#local-test-replay)
- [ ] [Verification](../lat.md/interfaces/cli.md#acceptance-scenarios)
  - [ ] Verify file preservation, read-only status, and approval boundaries in both setup modes.
  - [ ] Verify listener lifecycle and isolated local replay through the CLI.

### Simulation

- [ ] [Create a test Customer and establish billing time before defaults](../lat.md/interfaces/simulation.md#create-a-test-customer).
- [ ] [Inspect the clock without changing billing state](../lat.md/interfaces/simulation.md#inspect-the-clock).
- [ ] [Accept the exact confirmed target and separate billing from operational time](../lat.md/interfaces/simulation.md#advance-billing-time).
- [ ] [Interrupted advance recovery](../lat.md/interfaces/simulation.md#retry-an-interrupted-advance)
- [ ] Public integration: restrict [simulation](../lat.md/interfaces/simulation.md#before-you-start) to authorized, explicitly enabled, isolated test calls.
- [ ] [Verification](../lat.md/interfaces/simulation.md#acceptance-scenarios)
  - [ ] Verify rejected calls and recovery on the original Stripe test clock.
  - [ ] Verify accepted lifecycle changes and lazy resets, not clock readiness alone.

## Work method

Follow the linked contract and [architecture boundaries](../lat.md/architecture/boundaries.md). Identify dependencies for the active capability only. Integrate shared behavior with its first consumer.

Use a checkbox for each capability. Add sub-checkboxes only for known tasks that can be completed independently. Use plain bullets for context, blockers, and verification limits.

Keep completed production capabilities and pending verification. Omit completed checks, test descriptions and historical measurements.

Check each item after verification at its own boundary. Track internal implementation, public integration, and verification separately. Distinguish local checks and test doubles from live provider results. Do not expand implementation scope to close a verification gap.
