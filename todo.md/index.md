# Implementation checklist

[Lat](../lat.md/lat.md) defines required behavior. Checked items describe implemented capabilities, not complete contract coverage. Open items distinguish missing work from missing evidence.

## Contents

- [Business capabilities](#business-capabilities)
- [Integration capabilities](#integration-capabilities)
- [Work method](#work-method)

## Business capabilities

### Catalog

- [x] Validate [Plan declarations](../lat.md/domain/catalog.md#validate-declarations). Allow one Free Plan per Group. Only `default: true` enables automatic assignment.
- [x] Preview and [publish versioned offers](../lat.md/journeys/publishCatalog.md) per billing choice. Reuse accepted mappings across retries. Free Plans need no Stripe calls.
- [ ] Verify paid publication, interruption and competing publishers against live Stripe. [CLI](#cli) owns `push`.

[Local recovery tests](../packages/stripe/test/catalog/recovery.test.ts) cover lost readiness reads and competing Products with Jazz and a Stripe transport double. Finding a compatible Stripe Price for a missing choice still reads Plan history.

### Customers

- [x] Save, read, list and delete [Customers](../lat.md/domain/customer.md). Preserve omitted profile fields. Accept initial Free assignments, grants and Activity together.
- [x] [HTTP setup](../packages/stripe/test/api/http.test.ts) precedes commercial execution. A rejected Plan can leave Free access. Setup handlers can read, select or delete before the command reads the original Customer's state.
- [x] Reuse an [exclusive Stripe association](../lat.md/architecture/customerLifecycle.md#provider-association). Require confirmed provider cleanup before deleting linked Customer data.
- [x] List [saved Payment Methods](../lat.md/domain/customer.md#list-payment-methods) and derive the default from the observed preference. Initial coverage is best effort. [Pagination](../packages/stripe/src/payment-method/observations.ts) reads display fields for all matches but builds summaries only for the requested page.
- [ ] Verify late notifications cannot recreate a deleted Customer or affect a replacement with the same public ID.
- [ ] Verify synchronization and deletion against live Stripe.

Exact list totals require all matching IDs.

### Subscriptions

- [x] [Paid Start and Upgrade](../lat.md/architecture/boundaries.md#provider-coordination) report confirmed changes before payment interaction. [Core](../packages/synza/src/subscription/operations.ts) maps the result without executing deferred provider work.
- [x] [Select Free](../packages/synza/src/subscription/operations.ts) through both server APIs, HTTP and the browser SDK. Share [activation](../packages/synza/src/subscription/activation.ts) with Customer defaults. [Local Jazz tests](../packages/synza/test/subscription/free.test.ts) cover preserved consumption, Fresh replacement, rollback and competing Starts.
- [x] [Start a paid Plan](../packages/stripe/test/subscription/start.test.ts) through Direct or Checkout. Exclude incompatible [currencies](../lat.md/interfaces/stripe.md#currency-changes) across Groups for the same Stripe Customer. [Recover the original payment](../packages/stripe/test/subscription/verification.test.ts) without repeating creation. Commands and [signed deliveries](../packages/stripe/test/subscription/events.test.ts) share activation, grants and Activity. Late deliveries can link the original Invoice after replacement and termination.
- [x] Verify [Direct and Checkout expiry](../packages/stripe/test/subscription/expiry.test.ts) and independent selection after release. A matching late Direct closure or [delayed Checkout completion](../packages/stripe/test/subscription/events.test.ts) preserves the successor, consumption and Activity.
- [x] [Cancel and Resume](../packages/stripe/test/subscription/api.test.ts) existing paid agreements. [Core](../packages/stripe/test/subscription/agreement.test.ts) checks Resume no-ops and Free successor versions. [End](../packages/stripe/test/subscription/end.test.ts) preserves access loss at an earlier cutoff and the authorized Free version across interruption. Refusal releases only a new reservation.
- [x] [Observe renewal, restriction and restoration](../packages/stripe/test/subscription/agreement.test.ts) without replacing grants. Apply the cutoff separately from termination and Free fallback.
- [x] [Upgrade immediately](../packages/stripe/test/subscription/upgrade.test.ts) on the same paid cycle without a Schedule. Continue the original adjustment, verify application and grant Fresh once. Cancel follows the resulting cutoff. Restore a verified source independently of payment details. Notify accepted changes even if payment interaction fails. Close settled work after termination without changing the successor.
- [x] [Schedule paid Plan and cycle changes](../packages/stripe/test/subscription/schedule.test.ts). Require explicit Resume for Subscription-controlled End. Preserve confirmed intent and enforce restrictions during failed verification. Cancel or resume renewal without withdrawing an applied target awaiting eligibility. Reconcile release without a Schedule event.
- [x] [Upgrade during the final release phase](../packages/stripe/test/subscription/schedule.test.ts). Reconcile application or expiry across detachment. Reject attached pending Cancel. Require the full paid period for Schedule-controlled Cancel after application.
- [ ] Revisit scenario assertions at `02e56d6` in both `test/subscription` directories and the API, Setup and Entitlement suites. Cover retries with identical, competing and recreated sources and reentrant selection. The [Checkout fixture](../packages/stripe/test/api/checkout.ts) retains the shared exports.
- [x] Check [Schedule admission and replacement](../packages/stripe/test/subscription/schedule.test.ts) against the [command matrices](../lat.md/domain/subscription.md#subscription-command-decisions). Cover trial and recovery admission, retained End with Free on refusal, lost replacement, withdrawal and cycle application with local Jazz and simulated Stripe. Confirm repeated selections against the same target and agreement.
- [ ] Verify remaining [accounting effects](../lat.md/domain/subscription.md#billing-and-allowances) across competing transitions and delayed deliveries. Compare preserved commitments, balances, Activity and notifications with the original authorized work.
- [x] Reject stale activation for [Direct and Checkout Starts](../packages/stripe/test/subscription/verification.test.ts) and [scheduled changes](../packages/stripe/test/subscription/schedule.test.ts). Retain a verified Direct Subscription across a failed Invoice read and an owned Schedule across access loss.
- [x] [Recover upgrade anchors and Resume](../packages/stripe/test/subscription/upgrade.test.ts) without extending source access. Verify [all item pages](../packages/stripe/test/subscription/agreement.test.ts) and [distinct Checkout deliveries](../packages/stripe/test/subscription/events.test.ts). Keep uncertain mutations reserved after SDK retries.
- [ ] Verify remaining [uncertain outcomes](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes) across lost responses, competing commands, stale deliveries and Customer ID reuse. Delayed payments must not activate a successor or reopen closed work.

Local checks use Jazz and a Stripe SDK transport double. Isolated Stripe checks did not reproduce unpaid application after a pause. They do not verify live Synza behavior.

#### Stripe verification

Use the [configured API and webhook versions](../lat.md/interfaces/stripe.md#integration-scope-and-api-version). External checks require approval.

- [ ] Verify [Start routing](../lat.md/interfaces/stripe.md#payment-route-selection), initial collection, default removal or replacement, legacy fallback, authentication, hosted recovery and expiry.
- [ ] Check interrupted creation and definitive refusals, including a missing Customer or Price. Verify [currency conflicts](../lat.md/interfaces/stripe.md#currency-changes) with external subscriptions.
- [ ] Verify renewal, trial conversion, recovery, restriction, restoration, cancellation forms, refusal, interruption, cutoff changes, Resume and termination.
- [ ] Verify [immediate upgrades](../lat.md/interfaces/stripe.md#verification-by-operation): proration, anchor preservation, payment before application, expiry and End during pending payment. Collection-only pause remains unverified.
- [ ] Verify [Schedule control](../lat.md/interfaces/stripe.md#subscription-operations) for paid replacements, cycle-only changes, supported trials, withdrawal and End. Identify what proves ownership after interruption and when operator investigation is required.

#### Command integration

- [x] Check [Free selection authorization and default setup](../packages/stripe/test/api/http.test.ts), including Customer ID reuse during setup.
- [x] [HTTP Cancel and Resume](../packages/stripe/test/subscription/api.test.ts) refresh existing profiles and preserve omitted email. Paid-to-Free requires both permissions for the same Customer. Refusal preserves the first profile.
- [x] Verify [withdrawal authorization](../packages/stripe/test/subscription/api.test.ts) for scheduled paid changes against the assigned Plan and Customer.
- [ ] Verify invalid [HTTP results](../lat.md/interfaces/billingApi.md#shared-representations) do not repeat billing.

#### Customer integration

- [x] Show assignments, confirmed Free targets and cutoffs in [Customer summaries](../lat.md/domain/customer.md#customer-summaries).
- [x] Verify Get and List for [paid Changes](../packages/stripe/test/subscription/schedule.test.ts): assigned and scheduled cycles, unconfirmed replacement, withdrawal, application and End while eligibility is pending. [Incomplete Direct Start](../packages/stripe/test/subscription/start.test.ts) keeps Free usage available and the paid target out of summaries and Plan filters.

#### Host notifications

- [x] Dispatch `customer.updated` and `invoice.updated` before the 11 typed [commercial occurrences](../lat.md/interfaces/webhook.md#commercial-occurrences). Named handlers precede `*`. Verify [Customer lifetime isolation](../packages/stripe/test/setup/application.test.ts) and [Purchase acceptance](../packages/stripe/test/purchase/payment.test.ts) across commands and deliveries.
- [x] Share lifecycle dispatch across server calls, HTTP and webhooks. Report independent changes [before payment interaction](../packages/stripe/test/subscription/upgrade.test.ts). Notify once after a [dependent continuation](../packages/stripe/test/subscription/end.test.ts) succeeds or fails. Report [accepted restrictions](../packages/stripe/test/subscription/events.test.ts) even when the receipt remains retryable.

#### Entitlement integration

- [x] [Two Jazz clients](../packages/stripe/test/entitlement/authority.test.ts) on one local authority cannot overspend. [Paid Start](../packages/stripe/test/subscription/start.test.ts) checks Report against competing activation, grant rollback and lost verdicts. [Checkout](../packages/stripe/test/subscription/verification.test.ts) checks both command and delivery winners with simulated Stripe.
- [x] Check [renewal and restoration](../packages/stripe/test/subscription/agreement.test.ts), Free succession, one cutoff decision per attempt, [cycle preservation](../packages/stripe/test/subscription/schedule.test.ts) and [moved End after Upgrade](../packages/stripe/test/subscription/upgrade.test.ts).
- [ ] Verify remaining [atomic grants](../lat.md/domain/entitlement.md#grant-allocations) for paid replacements under competing deliveries and lost acceptance. Check Report ordering against replacement and consumption across Resume.
- [x] [Competing Core acceptances](../packages/synza/test/entitlement/grants.test.ts) for Free defaults and settled Purchases grant each Feature once and preserve usage.

### One-time purchases

- [x] Support [Purchase](../lat.md/domain/purchase.md) by Plan, Customer-scoped request ID or Purchase ID. Support Direct, hosted and server-only unattended payment, quantity, lookup and history.
- [x] Continue the original payment after interruption. Accept verified settlement and grants once across commands and webhooks.
- [x] [Retain verified command references](../packages/stripe/test/purchase/payment.test.ts) across failed item and delayed Intent reads, invalid JSON, malformed Intent IDs and unusable authentication evidence. Reject contradictory claims. Preserve both failures if retention fails.
- [x] Verify [competing first payment claims](../packages/stripe/test/purchase/payment.test.ts) across two Jazz backends on one local authority. Reject conflicting attribution and webhooks for unavailable reservations. Stripe uses a test double.
- [ ] Verify payment and recovery against live Stripe.

### Entitlements and usage

- [x] Expose [Check and Report](../lat.md/domain/entitlement.md) for Boolean and metered Features. Apply eligibility, spending order, recurring resets and all-or-nothing deductions.
- [x] [Evaluate accepted limits and reset intervals](../packages/synza/src/entitlement/allocations.ts) without rereading Plan inclusions. Exclude ended assignments. See [grant checks](#entitlement-integration).
- [x] Select [decision evidence](../lat.md/architecture/allowance.md#decision-evidence) for Check and Report. [Local Jazz tests](../packages/synza/test/entitlement/allocations.test.ts) distinguish zero from absence and reject invalid balances and competing claims. [Retries](../packages/synza/test/entitlement/grants.test.ts) can switch to mixed funding.

Memory cost still grows with exhausted purchases despite fewer returned rows. A future-dated first zero balance can require all matching exhausted grants. Customer summaries retain all eligible allocations.

### Invoices

- [x] Synchronize and list [finalized Invoice summaries](../lat.md/domain/invoice.md) per Customer. Display data does not prove settlement.
- [ ] Verify [upgrade preservation](../lat.md/interfaces/runtime.md#upgrade-preservation): exclude old drafts, retain finalized summaries without timestamps and preserve historical receipts.
- [ ] Verify InvoicePayment attribution and redelivery against live Stripe.

### Activity

- [x] Retain [selected Activity](../lat.md/domain/activity.md#activity-kinds) under the original native Customer ID. Capture [Resume clearance and Upgrade replacement](../packages/stripe/test/subscription/upgrade.test.ts) together.
- [x] Read [Purchase quantities](../packages/synza/src/purchase/acceptance.ts) from decimal strings and safe legacy integers. [Local Jazz tests](../packages/synza/test/activity/list.test.ts) distinguish unavailable quantities from zero.
- [x] Expose [Activity inspection](../lat.md/domain/activity.md#activity-inspection) on both servers. Verify [lifetime isolation](../packages/stripe/test/setup/application.test.ts) after deletion and host ID reuse. Cursor limits bound returned rows, not database work.
- [ ] Define metric populations, sources and windows before adding metrics.

## Integration capabilities

### Application setup and runtime

- [x] Check [failure classification](../lat.md/architecture/boundaries.md#failures-and-diagnostics) at Core bindings and Stripe composition. Keep [Core and nested Purchase failures](../packages/synza/test/api/error.test.ts) distinct from open provider failures.
- [x] Validate configuration. [Bind server-only operations and derive command methods](../packages/synza/src/setup/createSynza.ts). Derive Promise methods from Effect methods. [Both APIs](../packages/stripe/test/setup/application.test.ts) expose the same keys. Keep transaction and retry state outside `BillingContext`.
- [x] [Local runtime tests](../packages/stripe/test/setup/runtime.test.ts) cover shared startup failure, waiter cancellation, draining admitted work, repeated close and scoped release.
- [ ] Verify concurrent startup, cancellation and [shutdown](../lat.md/interfaces/runtime.md#runtime-lifetime) through both public APIs. Verify package entry points in distribution builds.

### Storage

- [x] Acquire Memory, SQLite, Remote or host-managed [Jazz storage](../lat.md/interfaces/runtime.md). Check [provider definitions against Core and host definitions against the provider](../packages/stripe/test/setup/runtime.test.ts). Await readiness. Leave host stores open.
- [x] Use one initial snapshot per package for fresh stores. This baseline does not migrate earlier development stores.
- [x] Deny [native billing access](../lat.md/architecture/authorization.md#native-data-access). Check [billing policies and restricted access](../packages/stripe/test/setup/permissions.test.ts) with an accessible host table.
- [x] Require [authority acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance) before dependent work. Check [conflict retries](../packages/synza/test/jazz/billingTransaction.test.ts) and [paid Start dispatch](../packages/stripe/test/subscription/start.test.ts).
- [x] Reopen SQLite with the same release. Verify [Customer operations](../packages/stripe/test/setup/runtime.test.ts), [Purchase terms and balances](../packages/stripe/test/purchase/payment.test.ts) and [Checkout continuation and receipt replay](../packages/stripe/test/subscription/start.test.ts) with simulated Stripe.
- [ ] Verify [accepted state and unfinished work across supported release upgrades](../lat.md/interfaces/runtime.md#upgrade-preservation).
- [ ] Review [accounting and provider query plans](../lat.md/architecture/storage.md#accounting-query-constraints).
- [ ] Verify live Remote acquisition, Customer operations and Plan version retention.

### Stripe

- [x] Bind the client and webhook secret. Keep display observations separate from payment evidence.
- [ ] Before adding Charge events, identify the operation and the evidence it lacks.
- [x] Open [hosted card setup](../lat.md/domain/customer.md#prepare-a-payment-method) for a linked Customer and authorize default selection separately. [Local tests](../packages/stripe/test/payment-method/management.test.ts) use Jazz and a Stripe transport double.
- [ ] Verify first-card setup, mandates, off-session use and default changes with and without a Subscription override against live Stripe.
- [x] Open [Customer Portal](../lat.md/journeys/openCustomerPortal.md) through Promise, Effect, HTTP and the browser SDK. [Local tests](../packages/stripe/test/customer/portal.test.ts) cover authorization, return URLs, competing first use and independent retries with Jazz and a Stripe transport double.
- [ ] Verify Portal sessions, payment preferences and automatic card updates against live Stripe. Reassess the Direct card-only restriction if payment types or settlement rules change.

### HTTP and browser SDK

- [x] Derive request, trusted input and result types from [command contracts](../packages/synza/src/api/commands.ts). Infer the provider action for `purchase`.
- [x] Expose [Purchase](../packages/synza/src/purchase/operations.ts) at the configured root. Check origins, inputs, destinations and [initial authorization](../lat.md/interfaces/billingApi.md#customer-resolution) before setup. Validate responses before sending them.
- [x] [The browser SDK](../packages/synza/src/api/client.ts) validates the root, sends credentials and distinguishes server, transport and response errors. [SDK tests](../packages/synza/test/api/client.test.ts) check Purchase routing, rejection of supplied Customer IDs and no retry after invalid responses.
- [x] [Endpoint tests](../packages/synza/test/api/endpoint.test.ts) check authorization before execution and rejection of undeclared result fields.
- [x] Verify Plan inference, Unicode mounts and [execution for the authorized Customer](../packages/stripe/test/api/http.test.ts). The [client bundle](../packages/synza/src/api/client.ts) excludes Effect, Jazz and server initialization.

Chrome checks used local endpoints for same-origin and cross-origin cookies. The SDK routing test uses a fetch double. The HTTP integration test connects the SDK to the mounted handler without a browser.

### Webhook processing

- [x] Verify raw [Stripe deliveries](../lat.md/interfaces/webhook.md#supported-events) before receipt creation. Route Customer, Payment Method, Purchase and Invoice observations. Skip provider work on completed duplicates.
- [x] Process [existing agreements and linked Invoices](../packages/stripe/src/subscription/events.ts). Keep [verified restrictions](../packages/stripe/test/subscription/end.test.ts) when Invoice attribution fails.
- [x] Process [immediate upgrade deliveries](../packages/stripe/src/subscription/events.ts) and preserve original Start attribution across replacements.
- [x] Process [owned Schedule deliveries](../packages/stripe/src/subscription/events.ts). Keep unverified intent retryable. Local tests use simulated Stripe.
- [x] Retain bounded diagnostics for unresolved work. Clear diagnostics on resolution. See [host notifications](#host-notifications).
- [x] Check [Invoice attribution](../lat.md/interfaces/stripe.md#invoice-evidence) with local Jazz and simulated Stripe. [Missing relationships and conflicting claims](../packages/stripe/test/subscription/events.test.ts) block completion without suppressing verified restrictions. Report [blocked collection](../packages/stripe/test/invoice/observation.test.ts) even if lifecycle processing fails.
- [x] Recheck retained Invoice ownership across both roles before [Start](../packages/stripe/test/subscription/start.test.ts) and [Upgrade](../packages/stripe/test/subscription/upgrade.test.ts) acceptance. Conflicting commands can continue after repair without another charge.
- [x] Distinguish [Schedule read failures](../packages/stripe/test/subscription/schedule.test.ts) from invalid evidence and attribution failures during Change, Resume and Upgrade. Keep uncertain commands bound to their original work.
- [x] Verify [Purchase redelivery after a lost completion verdict](../packages/stripe/test/purchase/payment.test.ts) through HTTP with local Jazz and simulated Stripe. Preserve consumption and the completed receipt.
- [ ] Verify [receipt completion](../lat.md/architecture/webhookProcessing.md#receipt-and-effect-acceptance) with grants and accounting across overlapping deliveries and command retries. Verify rejection and uncertain completion through HTTP.

### CLI

- [x] [`init` scaffolds both Jazz setup paths](../packages/cli/test/init.test.ts). Host-managed projects compose tables and permissions manually.
- [x] [`status` finds and checks configuration without opening storage](../packages/cli/test/commands.test.ts). Jazz connectivity, pending migrations, and catalog sync remain unavailable.
- [x] Use one `billing` export for [CLI publication](../packages/cli/test/commands.test.ts) and [client type inference](../packages/stripe/test/setup/configuration.test.ts) with either server API. The CLI reads Effect options without acquiring the server.
- [x] [`push` previews and publishes the catalog](../packages/stripe/test/setup/publication.test.ts). It leaves host-supplied Jazz open.
- [ ] Verify dependency installation and framework routes in host projects. Local tests type-check the Next.js route and use doubles for installation, `jazz-tools generate --check`, and [Stripe requests](../packages/stripe/test/setup/diagnostics.test.ts).
- [ ] Implement `check` and `check schema` using the [CLI validation rules](../lat.md/interfaces/cli.md#commands).
- [x] [Replay one local test event](../packages/cli/test/commands.test.ts). Local HTTP and [signed ingress tests](../packages/stripe/test/setup/replay.test.ts) use simulated Stripe retrieval. Sandbox retrieval remains unverified.
- [x] Start and stop [local listening](../lat.md/interfaces/webhookDelivery.md#local-listening) with a verified test key and explicit loopback URL. [CLI tests](../packages/cli/test/commands.test.ts) use a Stripe transport double and a substitute executable.
- [ ] Verify signed forwarding from Stripe CLI to the host with a compatible sandbox snapshot version.
- [ ] Deferred: Reconsider the [hosted relay and listener commands](../lat.md/ideas/hostedRelay.md) if developers need automatic offline recovery or retained delivery history. Resolve enrollment, retention limits and command selection before implementation.

### Simulation

- [ ] Restrict [simulation](../lat.md/interfaces/simulation.md) to authorized, explicitly enabled, isolated test calls. Create a test Customer with billing time set before defaults. Support read-only clock inspection.
- [ ] Accept only the confirmed target. Keep billing time separate from operational time. Recover interrupted advances on the original Stripe test clock.
- [ ] Verify rejected calls, lifecycle changes and lazy resets. Clock readiness alone is insufficient.

## Work method

Keep one entry per capability. Link to the owning contract. Separate implementation, integration and verification. Keep evidence limits and unresolved decisions. Remove completed test narratives, increment history and duplicate tasks.

Check work at its own boundary. Local Jazz and provider doubles do not establish live behavior. Ask before expanding scope or changing approved behavior.
