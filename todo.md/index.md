# Implementation checklist

[Lat](../lat.md/lat.md) defines required behavior. Checked items describe implemented capabilities, not complete contract coverage. Open items distinguish missing work from missing evidence.

## Contents

- [Business capabilities](#business-capabilities)
- [Integration capabilities](#integration-capabilities)
- [Phase 2: Core and Stripe review](#phase-2-core-and-stripe-review)
- [Work method](#work-method)

## Business capabilities

### Catalog

- [x] Validate [Plan declarations](../lat.md/domain/catalog.md#validate-declarations). Allow one Free Plan per Group. Only `default: true` enables automatic assignment.
- [x] Preview and [publish versioned offers](../lat.md/journeys/publishCatalog.md) per billing choice. Reuse accepted mappings across retries. Free Plans need no Stripe calls.
- [ ] Verify paid publication, interruption and competing publishers against live Stripe. [CLI](#cli) owns `push`.

[Local recovery tests](../packages/stripe/test/catalog/recovery.test.ts) cover lost readiness reads and competing Products with Jazz and a Stripe transport double. Finding a compatible Stripe Price for a missing choice still reads Plan history.

### Customers

- [x] Save, read, list and delete [Customers](../lat.md/domain/customer.md). Preserve omitted profile fields. Accept initial Free assignments, grants and Activity together.
- [x] Reuse an [exclusive Stripe association](../lat.md/architecture/customerLifecycle.md#provider-association). Require confirmed provider cleanup before deleting linked Customer data.
- [x] List [saved Payment Methods](../lat.md/domain/customer.md#list-payment-methods) and derive the default from the observed preference. Initial coverage is best effort.
- [ ] Verify late notifications cannot recreate a deleted Customer or affect a replacement with the same public ID.
- [ ] Verify synchronization and deletion against live Stripe.

Exact list totals require all matching IDs.

### Subscriptions

- [x] Support Free selection, Direct and Checkout Starts, same-cycle upgrades, scheduled Plan and cycle changes, Cancel and Resume. Core selects [timing](../lat.md/domain/subscription.md#change-timing).
- [x] Distinguish [plain cancellation from a selected Free target](../lat.md/domain/subscription.md#cancel-and-move-to-free). Only a confirmed target takes precedence over the current default at termination.
- [x] Authorize [withdrawal of confirmed intent](../lat.md/interfaces/billingApi.md#customer-resolution) before paid replacement. Block competing selections during pending payment. Allow independently verified cancellation.
- [x] Share [acceptance](../packages/synza/src/subscription/activation.ts) across commands and provider events. Keep assignment, eligibility, future intent and payment separate.
- [ ] Check remaining [command matrix](../lat.md/domain/subscription.md#subscription-command-decisions) cases against Customer summaries, access, balances and Activity. Include cycle application and abandonment without a commercial change.
- [ ] Verify [uncertain outcomes](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes) across lost responses, competing commands, stale deliveries and Customer ID reuse. Delayed payments must not activate a successor or reopen closed work.

Local checks use Jazz and a Stripe SDK transport double. [Provider observations](stripeAudit.md) do not establish live Synza behavior. Isolated Stripe checks did not reproduce unpaid application after a pause.

#### Stripe verification

Use the [configured API and webhook versions](../lat.md/interfaces/stripe.md#integration-scope-and-api-version). External checks require approval.

- [ ] Verify [Start routing](../lat.md/interfaces/stripe.md#payment-route-selection), initial collection, default removal or replacement, legacy fallback, authentication, hosted recovery and expiry.
- [ ] Check interrupted creation and definitive refusals, including a missing Customer or Price. Verify [currency conflicts](../lat.md/interfaces/stripe.md#currency-changes) with external subscriptions.
- [ ] Verify renewal, trial conversion, recovery, restriction, restoration, cancellation forms, refusal, interruption, cutoff changes, Resume and termination.
- [ ] Verify [immediate upgrades](../lat.md/interfaces/stripe.md#verification-by-operation): proration, anchor preservation, payment before application, expiry and End during pending payment. Collection-only pause remains unverified.
- [ ] Verify [Schedule control](../lat.md/interfaces/stripe.md#subscription-operations) for paid replacements, cycle-only changes, supported trials, withdrawal and End. Identify what proves ownership after interruption and when operator investigation is required.

#### Command integration

- [ ] Verify denial of equivalent unauthorized transitions and [profile refresh without creation](../lat.md/domain/customer.md#identify-http-requests) on Cancel and Resume.
- [ ] Verify invalid [HTTP results](../lat.md/interfaces/billingApi.md#shared-representations) do not repeat billing.

#### Customer integration

- [x] Show assignments, confirmed Free targets and cutoffs in [Customer summaries](../lat.md/domain/customer.md#customer-summaries).
- [ ] Complete paid change summaries on Get and List. Check continued Free access during incomplete Direct Starts.

#### Host notifications

- [x] Dispatch typed `customer.updated`, `invoice.updated` and wildcard [handlers](../lat.md/interfaces/webhook.md#when-handlers-run) after acceptance.
- [ ] Complete shared dispatch for qualifying lifecycle changes across server calls, HTTP and webhooks. Notify once after a dependent continuation succeeds or fails, not between cleanup and continuation.

#### Entitlement integration

- [ ] Verify [atomic grants](../lat.md/domain/entitlement.md#grant-allocations) for paid Starts and replacements under retries, competing deliveries and lost acceptance. Check Report ordering with independent Jazz clients.
- [ ] Complete [allowance changes](../lat.md/domain/entitlement.md#handle-subscription-changes) across renewal, restoration, Resume, cycle changes, Fresh replacement and termination. Preserve consumption and reset anchors where required.
- [ ] Decide whether [reset terms](../lat.md/domain/entitlement.md#reset-recurring-allowances) need immutable storage. Verify grant integrity before removing commercial term reconstruction from [allowance evaluation](../packages/synza/src/entitlement/allocations.ts).

### One-time purchases

- [x] Support [Purchase](../lat.md/domain/purchase.md) by Plan, Customer-scoped request ID or Purchase ID. Support Direct, hosted and server-only unattended payment, quantity, lookup and history.
- [x] Continue the original payment after interruption. Accept verified settlement and grants once across commands and webhooks.
- [ ] Verify competing first claims across separate Jazz backends.
- [ ] Verify payment and recovery against live Stripe.

### Entitlements and usage

- [x] Expose [Check and Report](../lat.md/domain/entitlement.md) for Boolean and metered Features. Apply eligibility, spending order, recurring resets and all-or-nothing deductions.
- [x] Use accepted Purchase limits without rereading inclusions. Exclude ended allocations. See [Subscription grant checks](#entitlement-integration).

### Invoices

- [x] Synchronize and list [finalized Invoice summaries](../lat.md/domain/invoice.md) per Customer. Display data does not prove settlement.
- [ ] Verify [upgrade preservation](../lat.md/interfaces/runtime.md#upgrade-preservation): exclude old drafts, retain finalized summaries without timestamps and preserve historical receipts.
- [ ] Verify InvoicePayment attribution and redelivery against live Stripe.

### Activity

- [x] Retain [Activity](../lat.md/domain/activity.md) for Customer creation and deletion, Purchase acceptance and Subscription activation under the original native Customer ID.
- [ ] Define inspection filters, ordering, pagination, metric populations, sources and windows. Expose authorized server inspection.
- [ ] Verify historical isolation after public ID reuse. Report missing coverage separately from zero.

## Integration capabilities

### Application setup and runtime

- [x] Validate configuration and bind [Promise and Effect methods](../lat.md/interfaces/billingApi.md#execution-surfaces) explicitly to shared operations. Keep transaction and retry state outside `BillingContext`.
- [x] Share lazy startup. Drain admitted calls before releasing owned resources on `close()` or scope exit.
- [ ] Verify concurrent startup, cancellation and [shutdown](../lat.md/interfaces/runtime.md#runtime-lifetime) in both management modes. Verify package entry points in distribution builds.

### Storage

- [x] Acquire Memory, SQLite, Remote or host-managed [Jazz storage](../lat.md/interfaces/runtime.md). Validate definitions and readiness. Leave host stores open.
- [x] Use one initial snapshot per package for fresh stores. This baseline does not migrate earlier development stores.
- [ ] Enforce and verify [native permissions](../lat.md/architecture/authorization.md#native-data-access) and [authority acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance) across public operations.
- [ ] Preserve accepted state and unfinished work across upgrades. Review accounting and provider query plans.
- [ ] Verify Customer operations on SQLite and Remote. Verify Plan version retention on Remote. Live Remote acquisition remains unverified.

### Stripe

- [x] Bind the client and webhook secret. Keep display observations separate from payment evidence.
- [ ] Use the [Stripe audit](stripeAudit.md) for unresolved provider assumptions. Require a named operation and missing evidence before adding Charge events.
- [ ] Support [independent payment preparation](../lat.md/domain/purchase.md#payment-interaction) for a linked Customer. Verify first-card setup, mandates, off-session use and default changes with and without a Subscription override.
- [ ] Expose [Customer Portal](../lat.md/journeys/openCustomerPortal.md) through both server APIs and HTTP. Handle competing first use. Verify authorization, return URLs and independent sessions on retry.
- [ ] Verify Portal sessions, payment preferences and automatic card updates against live Stripe. Reassess the Direct card-only restriction if payment types or settlement rules change.

### HTTP and browser SDK

- [x] Expose [Subscription](../packages/synza/src/subscription/http.ts) and [Purchase](../packages/synza/src/purchase/http.ts) commands at the configured root. Check origins, inputs, destinations and [authorization](../lat.md/interfaces/billingApi.md#customer-resolution) before writes. Validate responses before sending them.
- [ ] Implement [createSynzaClient](../lat.md/interfaces/billingApi.md#client-commands) with typed commands, root validation and credentialed `fetch`. Decode public errors. Distinguish transport and response failures without retrying mutations.
- [ ] Verify browser requests, cookies and type-only catalog inference. Exclude Effect, Jazz and server initialization from browser execution.

### Webhook processing

- [x] Verify raw [Stripe deliveries](../lat.md/interfaces/webhook.md#supported-events) before receipt creation. Route Customer, Payment Method, Purchase, Invoice and Subscription events. Skip provider work on completed duplicates.
- [x] Retain bounded diagnostics for unresolved work. Clear diagnostics on resolution. See [host notifications](#host-notifications).
- [ ] Check [Invoice attribution](../lat.md/interfaces/stripe.md#invoice-evidence) and blocked collection. Do not complete delivery while required payment or lifecycle work remains unresolved.
- [ ] Verify [receipt completion](../lat.md/architecture/webhookProcessing.md#receipt-and-effect-acceptance) with grants and accounting across overlapping deliveries and command retries. Verify rejection and uncertain completion through HTTP.
- [ ] Authenticate and retain [hosted deliveries](../lat.md/interfaces/webhookDelivery.md). Track attempts and replay results. Verify relay authentication and isolated replay.

### CLI

- [ ] Implement [configuration and file protection](../lat.md/interfaces/cli.md#configuration-and-files), `init`, `generate`, `status` and `push`. Limit `--yes` to the chosen command and mode.
- [ ] Implement `listen`, `listen enable`, `listen disable`, `listen retry` and `replay`.
- [ ] Verify [both setup modes](../lat.md/interfaces/cli.md#acceptance-scenarios), file preservation, read-only status, approvals, listener lifecycle and isolated replay.

### Simulation

- [ ] Restrict [simulation](../lat.md/interfaces/simulation.md) to authorized, explicitly enabled, isolated test calls. Create a test Customer with billing time set before defaults. Support read-only clock inspection.
- [ ] Accept only the confirmed target. Keep billing time separate from operational time. Recover interrupted advances on the original Stripe test clock.
- [ ] Verify rejected calls, lifecycle changes and lazy resets. Clock readiness alone is insufficient.

## Phase 2: Core and Stripe review

- [ ] After Subscription behavior and provider ownership align with Lat, run the [implementation review](implementationReview.md). Record confirmed gaps under the owning capability.

## Work method

Keep one entry per capability. Link to the owning contract. Separate implementation, integration and verification. Keep evidence limits and unresolved decisions. Remove completed test narratives, increment history and duplicate tasks.

Check work at its own boundary. Local Jazz and provider doubles do not establish live behavior. Ask before expanding scope or changing approved behavior.
