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
- [x] [Plan version retention](../lat.md/domain/catalog.md#plan-versions)
- [x] [Select matching ready offers and declared Free defaults](../lat.md/domain/catalog.md#purchase-selection).
- [x] [Preview without writes and recheck terms after approval](../lat.md/interfaces/stripe.md#configuration-and-preview).
- [x] [Publish and reuse Free Plans without Stripe](../lat.md/journeys/publishCatalog.md#publish-offers).
- [x] [Publish recurring and one-time Prices and reuse accepted mappings](../lat.md/interfaces/stripe.md#catalog-publication).
- [x] [Update Product names without revoking readiness](../lat.md/interfaces/stripe.md#display-metadata).
- [x] [Preserve accepted mappings across partial publication and competing publishers](../lat.md/architecture/catalogPublication.md#continuation-and-concurrency).
- [x] Public integration: resolve [shared publication configuration](../lat.md/interfaces/runtime.md#catalog-publication-configuration) without starting the server.
- [ ] Verification
  - [x] [Declaration checks and inference](../packages/synza/test/catalog/declarations.test.ts)
  - [x] [Plan retention](../packages/synza/src/catalog/retention.ts): [term matching](../packages/synza/test/catalog/versions.test.ts) and [Jazz Memory acceptance](../packages/synza/test/catalog/retention.test.ts)
  - [x] [Free publication](../packages/synza/test/catalog/freePublication.test.ts) and [selection](../packages/synza/test/catalog/freeSelection.test.ts) with Jazz Memory
  - [x] [Mixed publication and Customer defaults](../packages/stripe/test/catalog/publication.test.ts) and [competing publishers and recovery](../packages/stripe/test/catalog/recovery.test.ts) with Jazz Memory and a Stripe HTTP double
  - [x] Verify published offers through the serving [Memory instance](#application-setup-and-runtime).
  - [ ] Verify [CLI push](#cli).
  - [ ] Verify paid publication, interrupted requests, and competing publishers against live Stripe.

### Customers

[Internal Save](../packages/synza/src/customer/save.ts) · [Get and List](../packages/synza/src/customer/read.ts) · [Delete](../packages/synza/src/customer/delete.ts) · [Stripe adapter](../packages/stripe/src/customer/provider.ts)

- [x] [Create and update profiles without overwriting omitted fields](../lat.md/domain/customer.md#create-or-update-a-customer).
- [x] [Fill vacant Groups without restoring consumed units](../lat.md/domain/customer.md#free-defaults).
- [x] [Synchronize on request and reuse the accepted Stripe association](../lat.md/domain/customer.md#synchronize-with-stripe).
- [x] [Read local Customer summaries](../lat.md/domain/customer.md#get-a-customer).
- [x] [Filter and page Customers](../lat.md/domain/customer.md#list-customers).
- [x] [Delete owned records after confirmed provider cleanup](../lat.md/domain/customer.md#delete-a-customer).
- [x] Public integration
  - [x] Bind the Stripe adapter to Customer operations in the [runtime](#application-setup-and-runtime).
  - [x] Expose `upsertCustomer`, `getCustomer`, `listCustomers`, and `deleteCustomer` through both server APIs.
  - [x] Dispatch [`customer.updated`](../lat.md/interfaces/webhook.md#when-handlers-run) when Save accepts new defaults.
- [ ] [Verification](../lat.md/architecture/customerLifecycle.md#verification)
  - [x] Internal [Save](../packages/synza/test/customer/save.test.ts) and [reads](../packages/synza/test/customer/read.test.ts) with Jazz Memory
  - [x] [Synchronization, deletion, and recovery](../packages/stripe/test/customer/lifecycle.test.ts) with Jazz Memory and a Stripe HTTP double
  - [x] [Customer requests](../packages/stripe/test/customer/requests.test.ts) retain [private causes](../lat.md/architecture/boundaries.md#failures-and-diagnostics) without exposing Stripe errors in JSON.
  - [ ] Verify late notifications cannot recreate a deleted Customer or affect its replacement.
  - [x] Verify Customer creation, lookup and deletion through the [Promise and Effect APIs](../packages/stripe/test/setup/application.test.ts).
  - [ ] Verify synchronization and deletion against live Stripe.

### Subscriptions

[Internal `subscribe`](../packages/synza/src/subscription/start.ts) and [Customer Save](#customers) share [occupancy](../packages/synza/src/subscription/occupancy.ts) and [Free activation](../packages/synza/src/subscription/activation.ts).

- [x] [Activate a Free default and grant its exact version's allowances](../lat.md/domain/subscription.md#activation).
- [x] [Select a Plan and cycle and check occupancy for explicit Start requests](../lat.md/domain/subscription.md#plan-selection). Resolve retained terms before current declarations.
- [x] [Start a Free Plan in a vacant scope](../lat.md/domain/subscription.md#new-subscriptions) or [keep the current Free assignment](../lat.md/domain/subscription.md#select-the-current-plan).
- [x] [Replace a Free Plan with another Free Plan](../lat.md/domain/subscription.md#replacement-allowances) and record [one replacement](../lat.md/domain/activity.md#activity-kinds).
- [x] [Paid Start and activation](../lat.md/domain/subscription.md#activation)
  - [x] [Prepare a captured selection](../packages/synza/src/subscription/paidStart.ts) and [bind one payment route](../packages/stripe/src/subscription/preparation.ts). Only the confirmed creator receives dispatch permission.
  - [x] [Create or recover a Direct payment](../packages/stripe/src/subscription/direct.ts). [Accept activation, Free replacement or terminal closure](../packages/synza/src/subscription/completion.ts) from commands and applicable webhooks.
  - [x] [Create and recover subscription Checkout](../packages/stripe/src/subscription/checkoutPayments.ts). Reauthorize Session navigation separately from payment acceptance.
- [ ] [Immediate paid Change](../lat.md/domain/subscription.md#change-a-plan)
- [ ] [Schedule and replace future Changes](../lat.md/domain/subscription.md#replace-a-scheduled-change).
- [ ] [Activate a scheduled replacement at its boundary](../lat.md/domain/subscription.md#scheduled-activation).
- [x] [Keep the current Plan and cycle without new charges or grants when nothing is pending](../lat.md/domain/subscription.md#select-the-current-plan).
- [ ] [Billing-cycle changes](../lat.md/domain/subscription.md#change-the-billing-cycle)
- [ ] [Cancellation and Free fallback](../lat.md/domain/subscription.md#cancel-and-move-to-free)
- [ ] [Resume](../lat.md/domain/subscription.md#resume)
- [ ] [Renewal and payment failure](../lat.md/domain/subscription.md#renewal-and-payment-failure)
- [ ] [Trial access](../lat.md/domain/subscription.md#trial-access)
- [ ] [Payment continuation](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes)
- [ ] [Currency changes](../lat.md/domain/subscription.md#change-currency)
- [ ] Public integration
  - [x] Expose Start through `subscribe` on both server APIs and HTTP.
  - [ ] Expose `cancel` and `resume` through both server APIs.
  - [ ] Expose `subscribe` through the [browser SDK](#http-and-browser-sdk).
- [ ] Verification
  - [x] [Internal Free activation, grants, and reset anchors](../packages/synza/test/subscription/activation.test.ts) with Jazz Memory
  - [x] [Free Start, no-op and replacement](../packages/synza/test/subscription/free.test.ts) with Jazz Memory, including competing selections and Customer ID reuse.
  - [x] [Unified Start](../packages/stripe/test/subscription/start.test.ts) with Jazz Memory, two local authority clients and a Stripe HTTP double. Covers competing selections, Direct and Checkout through Promise and Effect, retained routes, no-op and unsupported changes.
  - [x] [Direct recovery](../packages/stripe/test/subscription/recovery.test.ts) retains the verified Subscription when commands or webhooks cannot read the initial invoice.
  - [x] [Report and Free replacement in both acceptance orders](../packages/stripe/test/entitlement/authority.test.ts) with two clients on one local Jazz server.
  - [x] [Paid Start preparation](../packages/stripe/test/subscription/preparation.test.ts) with Jazz Memory, two local authority clients and a Stripe HTTP double. Covers competing currencies, exclusive permission and lost acceptance results. No payment creation.
  - [x] [Subscription Checkout](../packages/stripe/test/subscription/checkout.test.ts) with Jazz Memory, two local authority clients and a Stripe HTTP double. Covers Session recovery, competing activation, expiry, navigation and reordered deliveries. Rejects conflicting invoices and [retains payment links after read failures or late settlement](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes).
  - [ ] Verify [command decisions](../lat.md/domain/subscription.md#subscription-command-decisions) and accepted lifecycle results through public calls.

### One-time purchases

[Internal operations](../packages/synza/src/purchase/operations.ts) · [Stripe adapter](../packages/stripe/src/purchase/provider.ts) · [Webhook processing](../packages/stripe/src/webhook/processing.ts)

- [x] [Purchase identification](../lat.md/domain/purchase.md#buy-a-plan) by Plan, optional Customer-scoped `requestId` or Purchase ID. Concurrent submissions and definitive failures preserve the binding.
- [x] [Quantity admission](../lat.md/domain/catalog.md#set-prices-and-billing-cycles), exact totals, [atomic grants](../lat.md/domain/purchase.md#accept-payment) and [retained quantity](../lat.md/domain/activity.md#activity-kinds).
- [x] [Interaction requirements](../lat.md/domain/purchase.md#payment-interaction) across Direct, hosted and server-only unattended payment. [Payment Method](#payment-methods) preparation remains separate.
- [x] [Stripe settlement evidence](../lat.md/interfaces/stripe.md#purchase-payments), [signed deliveries](#webhook-processing) and [bounded reconciliation](../lat.md/domain/purchase.md#handle-uncertain-payment).
- [x] Promise and Effect commands, [local lookup and history](../lat.md/domain/purchase.md#read-purchases) and [HTTP Purchase authorization](../packages/stripe/test/api/http.test.ts).
- [ ] Verification
  - [x] [Competing claims, Customer replacement during retries, quantity, payment, rollback, replay and scoped pagination](../packages/stripe/test/purchase/payment.test.ts) and [public recovery](../packages/stripe/test/setup/application.test.ts) with Jazz Memory and a Stripe HTTP double.
  - [x] Recover a lost Checkout response with one [Session lookup by PaymentIntent](../lat.md/interfaces/stripe.md#operation-identity-and-correlation) in the Purchase tests.
  - [ ] Verify competing first claims across separate Jazz backends.
  - [ ] Verify live Stripe payment and recovery.

### Entitlements and usage

[Allocations](../packages/synza/src/entitlement/summary.ts) · [Internal Check and Report](../packages/synza/src/entitlement/usage.ts) · [Period evaluation](../packages/synza/src/entitlement/period.ts)

- [x] [Source eligibility, exact combined balances, and spending order](../lat.md/domain/entitlement.md#combine-subscription-and-purchased-units)
- [x] [Boolean and metered access checks without consumption](../lat.md/domain/entitlement.md#check-feature-access)
- [x] [Boolean reports and all-or-nothing deductions](../lat.md/domain/entitlement.md#report-access-or-usage)
- [x] [Recurring period evaluation on Check and reset with Report](../lat.md/domain/entitlement.md#reset-recurring-allowances)
- [ ] [Allowance changes across subscription transitions](../lat.md/domain/entitlement.md#handle-subscription-changes)
- [x] Public integration: expose `check` and `report` through both [server APIs](../lat.md/interfaces/billingApi.md#execution-surfaces).
- [ ] Verification
  - [x] [Allocation summaries](../packages/synza/test/entitlement/summary.test.ts) and [usage workflows](../packages/synza/test/entitlement/usage.test.ts) with Jazz Memory and injected failures
  - [x] Check concurrent usage reports at reset boundaries with [two clients on one local Jazz server](../packages/stripe/test/entitlement/authority.test.ts).
  - [x] Verify Check and Report through the Promise and Effect APIs.

### Invoices

- [x] [Accept coherent invoice observations independently of payment decisions](../lat.md/domain/invoice.md#synchronize-invoice-observations).
- [x] [Preserve draft deletion across delayed observations](../lat.md/architecture/webhookProcessing.md#retention-and-removal).
- [ ] [Page local Customer invoice summaries](../lat.md/domain/invoice.md#list-invoices).
- [ ] [Expose payment continuation and finalization errors in the affected operation](../lat.md/domain/invoice.md#payment-attention).
- [ ] Public integration: expose `listInvoices` through both server APIs.
- [ ] [Verification](../lat.md/domain/invoice.md#acceptance-scenarios)
  - [x] Verify [deletion ordering](../packages/stripe/test/invoice/observation.test.ts), [payment continuation without a usable summary](../packages/stripe/test/invoice/attention.test.ts) and [Direct Start attention per invoice condition](../packages/stripe/test/subscription/direct.test.ts).
  - [ ] Verify Customer-scoped pages through both APIs without Stripe requests.

### Payment methods

- [x] [Verify ownership and accept coherent saved method summaries](../lat.md/domain/paymentMethod.md#synchronize-saved-payment-methods).
- [ ] Apply verified Customer defaults across known methods.
- [x] Clear a [confirmed stale default](../lat.md/domain/paymentMethod.md#synchronize-saved-payment-methods) after Direct rejection without retrying payment.
- [x] Preserve terminal detachment even if attachment arrives later.
- [x] [Page local Customer summaries without detached methods](../lat.md/domain/paymentMethod.md#list-payment-methods) through `listPaymentMethods` on both server APIs.
- [ ] [Verification](../lat.md/domain/paymentMethod.md#acceptance-scenarios)
  - [ ] Verify concurrent updates, ownership changes, and delayed attachment.
  - [ ] Verify Customer-scoped pages through both APIs without Stripe requests.
  - [x] Verify [Effect pages and Purchase routing](../packages/stripe/test/purchase/payment.test.ts) without remote default reads.

### Activity

- [ ] [Activity capture](../lat.md/domain/activity.md#activity-kinds)
  - [x] Record [Plan version publication](#catalog) once across recovery.
  - [x] Record [Customer creation, Free default activation, and deletion](#customers).
  - [x] Record [purchase acceptance](#one-time-purchases) once across replay.
  - [ ] Record remaining subscription transitions and changes to future intent.
  - [ ] Record verified invoice attention independently of display updates.
  - [x] Record [confirmed processing failures](../lat.md/architecture/webhookProcessing.md#failure-and-continuation) without replacing completed receipts.
    - [Purchase webhook tests](#webhook-processing) verify retention after a rejected completion and successful retry.
- [x] [Retain creation, activation, and deletion records under the original native Customer ID](../lat.md/domain/activity.md#retention-and-deletion).
- [ ] [Define inspection filters, ordering, and pagination](../lat.md/domain/activity.md#activity-inspection).
- [ ] [Define metric populations, sources, and windows](../lat.md/domain/activity.md#activity-metrics).
- [ ] Host integration: provide authorized server-side inspection of retained activity and metrics.
  - No method signatures are selected.
- [ ] Verification
  - [x] Retention through internal `deleteCustomer` in [Customer lifecycle tests](#customers)
  - [ ] Verify historical details and isolation after public ID reuse.
  - [ ] Verify failure history after successful retry and no failure record for uncertain acceptance.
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
  - [x] [Configuration and inferred types](../packages/stripe/test/setup/configuration.test.ts) without starting Jazz
  - [x] [Public operations](../packages/stripe/test/setup/application.test.ts) with Jazz Memory and a Stripe HTTP double. Includes Free defaults, usage, notifications and signed Purchase recovery.
  - [x] [Runtime](../packages/stripe/test/setup/runtime.test.ts) with host startup races, managed release failure and exclusive SQLite ownership.
  - [ ] Verify concurrent startup, cancellation, and shutdown in both storage modes.
  - [x] Verify [package entry points](../lat.md/interfaces/runtime.md#package-integration-interfaces) with native Node resolution and a generated host app with an extra table and nullable Customer column. Used workspace packages, not a distribution build.

### Storage

- [x] Reject missing storage, missing SQLite paths, and conflicting Remote credentials in [configuration](#application-setup-and-runtime).
- [x] [Open Synza-managed stores](../lat.md/architecture/storage.md#store-options)
  - [x] Memory
  - [x] SQLite
  - [x] Remote configuration and acquisition path. No live verification.
- [x] [Use host-managed Jazz without closing it](../lat.md/architecture/storage.md#storage-modes). `load()` supplies `{ jazz, app }` directly or by Promise.
- [ ] [Billing data permissions](../lat.md/architecture/authorization.md#native-data-access)
- [x] [Check billing definitions and store readiness](../lat.md/interfaces/runtime.md#storage-support-and-compatibility).
- [ ] [Preserve accepted state and unfinished work across upgrades](../lat.md/interfaces/runtime.md#upgrade-preservation).
- [x] Retry confirmed [transaction conflicts](../packages/synza/src/jazz/billingTransaction.ts) with fresh allowance facts. See [usage verification](#entitlements-and-usage).
- [ ] Public integration: require [authority acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance) before reporting success.
- [ ] Verification
  - [ ] Verify native access denials and upgrade preservation.
  - [ ] Review [accounting and provider query plans](../lat.md/architecture/storage.md#accounting-query-constraints).
  - [ ] Check [Plan version retention](#catalog) and [Customer operations](#customers) on SQLite.
  - [ ] Check Plan version retention and Customer operations on Remote.
  - The [SQLite reopen test](../packages/stripe/test/setup/runtime.test.ts) checks Customer persistence. Remote requires separate verification.

### Stripe

[Stripe tables](../packages/stripe/src/jazz/stripe.schema.ts) belong to the integration. [Catalog](#catalog), [Customers](#customers), and [One-time purchases](#one-time-purchases) own their adapter work.

- [x] [Route paid subscription Start to direct payment or Checkout](../lat.md/interfaces/stripe.md#payment-route-selection).
- [ ] [Correlate subscription selections, payments, and provider resources](../lat.md/interfaces/stripe.md#operation-identity-and-correlation).
- [ ] [Execute subscription changes and verify applied terms](../lat.md/interfaces/stripe.md#subscription-operations).
- [ ] [Recover uncertain subscription requests without repeating charges](../lat.md/interfaces/stripe.md#remote-execution-and-local-acceptance).
- [ ] [Create independent portal sessions for the verified Customer](../lat.md/interfaces/stripe.md#billing-portal).
- [ ] Public integration
  - [x] Bind the [configured client and webhook secret](../lat.md/interfaces/stripe.md#integration-scope-and-api-version) to the runtime.
  - [ ] Expose [customerPortal](../lat.md/journeys/openCustomerPortal.md) through both server APIs and the browser command.
- [ ] Verification
  - [x] [Pinned API version](../packages/stripe/src/setup/protocol.ts) and unchanged idempotency key on Customer creation and SDK retry with the [Customer HTTP double](#customers)
  - [ ] Verify [portal authorization, return URLs, and independent retries](../lat.md/journeys/openCustomerPortal.md#acceptance-scenarios) through public calls.
  - [ ] Verify subscription routing, recovery, and portal sessions against live Stripe.

### HTTP and browser SDK

- [x] [Validate approved origins, relative paths, and loopback HTTP](../packages/synza/src/api/destinations.ts).
- [x] Apply [return policy](../lat.md/interfaces/billingApi.md#return-destinations) before writes and when reusing links.
- [x] Enforce [request origin and cookie controls](../lat.md/architecture/authorization.md#http-controls).
- [x] [Identify and authorize each command before Customer writes](../lat.md/interfaces/billingApi.md#customer-resolution).
- [x] [Initialize the authorized Customer and check identity on reuse](../lat.md/domain/customer.md#identify-http-requests).
- [ ] Public integration
  - [x] Mount [billing.handler](../lat.md/interfaces/billingApi.md#client-commands) at the configured root.
  - [ ] Provide `createSynzaClient` with typed commands, root validation, and credentialed requests.
  - [ ] Distinguish transport failures from invalid responses without retrying mutations.
  - [ ] Share [public error handling](../lat.md/interfaces/billingApi.md#shared-errors) across server APIs, HTTP, and the SDK.
- [ ] Verification
  - [x] [Destination helper](../packages/synza/test/api/destinations.test.ts) and [configuration](#application-setup-and-runtime), not browser navigation
  - [x] [HTTP requests, authorization denials and error responses](../packages/stripe/test/api/http.test.ts) using Fetch requests in Node.
  - [ ] Verify browser requests and cookie behavior.

### Webhook processing

[Internal Stripe event dispatch](../packages/stripe/src/webhook/events.ts) handles purchases, applicable Direct and Checkout Start events, basic invoice observations and invoice deletion.

- [x] Accept [signed purchase deliveries](../lat.md/architecture/webhookProcessing.md#delivery-verification) in the internal handler.
- [x] [Process purchase redeliveries](../lat.md/architecture/webhookProcessing.md#processing-protocol) without repeating grants.
- [ ] [Route remaining supported events](../lat.md/interfaces/webhook.md#supported-events)
  - [x] Subscription Checkout completion
  - [ ] Remaining subscription lifecycle and schedules
  - [ ] Invoices
  - [x] [Saved payment methods](#payment-methods)
- [ ] [Authenticate and retain hosted deliveries](../lat.md/interfaces/webhookDelivery.md#stored-delivery-authentication).
- [ ] [Track delivery attempts and replay results](../lat.md/interfaces/webhookDelivery.md#delivery-results-and-replay).
- [x] Public integration
  - [x] Process the raw request through the [webhook route](../lat.md/interfaces/webhook.md#webhook-route) before acknowledging delivery.
  - [x] Register and invoke [named and wildcard handlers](../lat.md/interfaces/webhook.md#handler-delivery) after acceptance.
- [ ] Verification
  - [x] Signed purchase redelivery after a mismatch and duplicate delivery without refilling credits. [Purchase tests](#one-time-purchases) use SDK-generated signatures and an HTTP double.
  - [x] Reject invalid signatures and foreign destinations before receipt creation or Stripe reads.
  - [x] Skip Stripe requests on redelivery of processed events.
  - [x] Verify active claims, takeover, stale workers and [atomic receipt and effect acceptance](../lat.md/architecture/webhookProcessing.md#receipt-and-effect-acceptance) in [purchase tests](../packages/stripe/test/purchase/payment.test.ts) with Jazz Memory.
  - [x] Verify [concurrent draft deletion](../packages/stripe/test/invoice/observation.test.ts) with two clients on one local Jazz server.
  - [ ] Verify rejection and uncertain completion through HTTP.
  - [x] Verify host handler failures do not undo accepted changes.
  - [ ] Verify [relay authentication and replay](../lat.md/interfaces/webhookDelivery.md#transport-scenarios).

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

Mention completed work only when it clarifies what remains. Link the implementation and evidence once. Do not repeat contracts or list test cases.

Check each item after verification at its own boundary. Track internal implementation, public integration, and verification separately. Distinguish local checks and test doubles from live provider results. Do not expand implementation scope to close a verification gap.
