# Boundaries

The host authorizes actions. Synza decides billing outcomes, integrations verify provider facts, providers execute remote billing, and Jazz accepts local changes.

## Table of contents

Read the trust boundary, then follow the owning contracts.

- [Trust boundary](#trust-boundary)
- [Execution layers](#execution-layers)
  - [Domain building blocks](#domain-building-blocks)
- [Application composition](#application-composition)
- [Provider coordination](#provider-coordination)
  - [Provider facts and local reads](#provider-facts-and-local-reads)
- [Failures and diagnostics](#failures-and-diagnostics)
- [Jazz and deployment boundaries](#jazz-and-deployment-boundaries)
- [Allowance responsibility](#allowance-responsibility)
- [Responsibilities](#responsibilities)

## Trust boundary

HTTP identification resolves the Customer. For trusted server calls, Synza relies on the host to identify the Customer. The host authorizes each action and controls which data clients receive.

[[billingApi]] owns shared calling contracts. [[authorization#Host boundary|Authorization]] owns action permissions and [[authorization#Native data access|data-access boundaries]].

## Execution layers

HTTP transport, billing execution, and storage are separate layers. The host can choose the browser client and server router independently of Effect.

```text
Browser SDK → HTTP handler ─┐
Promise method ─────────────┼→ Shared Effect operation → Jazz or payment provider as needed
Effect method ──────────────┘
```

| Layer               | Role                                                                             |
| ------------------- | -------------------------------------------------------------------------------- |
| Browser client      | Send commands and decode responses.                                              |
| HTTP handler        | Match routes, validate requests, apply host authorization, and encode responses. |
| Billing execution   | Use Effect to coordinate the shared billing logic, dependencies, and failures.   |
| Jazz                | Accept authoritative local state changes.                                        |
| Payment integration | Verify provider facts and request remote billing work.                           |

Trusted server calls bypass HTTP. Effect methods return the operation for the caller to compose. Promise methods run it. HTTP handlers adapt requests and results for supported commands. All paths use the same readiness checks and transaction rules. See [[billingApi#Execution surfaces]], [[runtime#Runtime lifetime]] and [[deployment]].

The application coordinates Customer, Subscription and Purchase operations. Core owns their provider-independent decisions and local acceptance rules. Only operations that require Stripe call it.

Domain contracts own decisions. [[storage#Jazz transaction acceptance|Storage]] owns authority acceptance and conflict handling.

### Domain building blocks

Use these questions to choose the building blocks an operation needs. They do not prescribe a file layout.

Start with the required outcome. Specify a technical mechanism only when the guarantee depends on it. Distinct failure causes can require the same billing decision.

Engineering guidance: read each required fact once per consistency boundary. Read it again only if it can change and the change affects the decision. A database retry cannot refresh external evidence.

| Axis                | Question                           | Examples                                                                |
| ------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| Responsibility      | Who owns these rules and outcomes? | Customers, Catalog, Subscriptions, Allowances                           |
| Code role           | What does the code do?             | Model and rules, orchestration, storage, boundary adaptation            |
| Operation type      | What work is performed?            | Command, query, observation, reconciliation                             |
| Technical primitive | What mechanism supports the work?  | Serializable transaction, receipt, request step, revision, scope |

| Concept                 | Use in Synza                                                                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model                   | Domain types, invariants, and decisions in business terms.                                                                                                                                                       |
| Command                 | A request to change state.                                                                                                                                                                                       |
| Aggregate               | The facts and rules that must stay consistent to preserve an invariant.                                                                                                                                          |
| Event                   | An accepted business fact. Keep it separate from provider notifications ([[webhook]]) and host callbacks ([[webhook#Register handlers]]).                                                                        |
| View or query           | A result derived from accepted billing state.                                                                                                                                                                    |
| Projection              | A stored read model derived from accepted changes. Add one only for a specific read requirement. Specify replay and delivery guarantees separately.                                                              |
| Policy                  | A business rule. Use pure functions for decisions. Handle event-triggered execution separately.                                                                                                                  |
| API                     | Caller-facing input, result, and error contracts over shared operations. Domain topics own operation contracts; [[billingApi]] owns shared calling rules.                                                        |
| Observation             | Obtain and record selected provider facts without requesting a provider mutation. Identity and ownership checks do not make an observation proof of settlement or access. See [[invoice]]. |
| Evidence                | Facts used to establish a specific claim, such as applied terms or an accepted provider payment outcome. [[stripe#Verification by operation]] owns Stripe evidence requirements.                                 |
| Verification            | Check whether evidence establishes the required claim. Observations also require verification of identity, ownership, and completeness.                                                                          |
| Reconciliation          | Compare provider facts with local billing state and determine permitted local changes. See [[stripe#Remote execution and local acceptance]] and [[webhookProcessing]].                                           |
| Acceptance              | Confirm related local changes at the Jazz authority after checking the relevant conditions. Provider calls stay outside database-only retries. See [[storage#Jazz transaction acceptance]].                      |
| Orchestration           | Coordinate facts, decisions, provider work, and local acceptance in the order the operation requires.                                                                                                            |
| Storage and persistence | Read and retain required billing state. Persistence alone proves neither authority acceptance nor production durability. [[storage]] owns database access and resource ownership.                                |

An observation can refresh local facts. Specify the direction of each synchronization. For example, [[stripe#Customer synchronization]] sends accepted local profile details to the provider.

## Application composition

Organize code around complete operations. Separate business decisions, dependencies, provider evidence, and local acceptance.

- `synza` owns public methods, HTTP ingress, request resolution, local workflows and billing acceptance rules. Integrations coordinate paid execution and compose Core operations with provider records in one Jazz transaction. Core uses no provider SDK types, credentials, or notification variants.
- The host supplies one payment provider. `synza` defines operation contracts and does not import an integration. `@synza/stripe` uses `synza/provider` and owns Stripe requests, verification, webhook processing and provider records.
- The integration combines the table declarations. The coordinator passes one Jazz transaction to billing and provider operations for [[storage#Acceptance composition]]. Neither participant opens a nested transaction.
- Entry points adapt authorized inputs and results for shared operations. Trusted calls do not depend on automatic HTTP setup.
- Pure functions return decisions or refusals from supplied facts. Effect obtains facts, reads the relevant clock, generates identities, and coordinates I/O. Keep provider calls outside database-only retries.
- Decode the required facts. Check ownership, settlement, eligibility, and freshness separately from data format. Distinguish unknown values from absent values. Keep omission, preservation, replacement, and clearing distinct.

For operations that use provider facts, the retry boundary is local. Each operation defines when provider work is required.

```text
Provider work outside the database retry
└── Supply verified facts for local acceptance
    ├── Serializable transaction: read fresh local facts, decide, and write
    └── Await authority acceptance
        ├── Accepted → return the accepted outcome
        ├── Confirmed conflict → retry only the transaction
        └── Other rejection or uncertain outcome → follow the operation's failure rules
```

A database retry cannot refresh provider facts. See [[storage#Jazz transaction acceptance]].

The [[runtime#Runtime lifetime|runtime]] acquires stable dependencies in one scope. The private `BillingContext` makes them available to shared operations. Pass each call's facts, transactions, evidence, and mutable progress explicitly. Keep them out of shared state. Preserve the call's tracing, interruption, and execution context.

Keep dependencies acyclic. Core completion does not call selection; provider synchronization reads accepted Customer facts rather than invoking Save. [[webhook#Handler execution|Notifications]] use accepted values or read-only summaries, not maintenance queries or configured facades.

Promise and Effect methods call the same billing operation. When a caller supplies a transaction, package APIs must use it instead of starting another.

Declaration entry points preserve the same declaration meaning under [[catalog]]. Branding and registration are implementation choices under [[catalog#Validate declarations]]. Public summaries remain compatibility projections, not internal policy inputs.

## Provider coordination

Core owns commercial decisions and local acceptance. Integrations establish provider support, execute authorized changes, verify evidence and reconcile uncertain outcomes. Never substitute a different outcome for an unsupported request.

Rely on documented provider guarantees for the configured API version and mode. Verify the facts Synza needs to accept a result or recover safely. Add an independent runtime check only when it changes a Synza decision and prevents a concrete business failure.

Catalog continuation follows [[catalogPublication#Continuation and concurrency]]. Customer synchronization and removal follow [[customerLifecycle]] and [[stripe#Customer synchronization]].

| Subscription responsibility | Owner |
| --- | --- |
| Permitted transition and consent | [[subscription#Subscription command decisions]], [[authorization#Host boundary]] |
| Financial safety and uncertainty | [[subscription#Pending payments and unknown outcomes]] |
| Stripe capabilities, ownership and payment evidence | [[stripe#Subscription operations]], [[stripe#Verification by operation]] |
| Local consistency across commands, deliveries and reconciliation | [[storage#Acceptance composition]] |

Stripe account and environment selection follow [[stripe#Integration scope and API version|host configuration]].

Provider calls and local acceptance are separate. An unknown remote outcome can require operator or provider correction. Existing stored evidence requires an approved transition before removal.

[[catalogPublication]] owns publisher coordination, [[customerLifecycle]] owns Customer creation and removal, and [[webhookProcessing]] owns receipt completion and delivery-driven processing.

### Provider facts and local reads

A local read model can serve provider-owned facts without making Core the authority for them. Provider ownership does not require a remote request for every read.

| Decision or fact | Authority | Local use |
| --- | --- | --- |
| Payment execution and settlement | Provider | The integration verifies payment evidence against the authorized terms. |
| Payment observations | Provider | The integration retains facts needed for a specific read or decision. |
| Payment preference | Provider | Follow [[stripe#Payment route selection]]. A method selected for one payment is not an independent default. |
| Purchase fulfillment | Core | [[purchase#Read purchases]] reports local acceptance, not live payment status. |
| Subscription activation | Core | Apply [[subscription#New subscriptions#Activation]] to verified evidence. |
| Invoice facts | Provider | Serve local summaries as defined in [[invoice]]. They do not prove payment. |
| Uncertain payment outcomes | Provider for execution, Core for acceptance | The integration reconciles provider evidence with local intent. |

For each retained observation, define its source, how it is updated and what invalidates it. Reuse it when it meets the decision's evidence and freshness requirements. If evidence is missing, insufficient, conflicting or stale, obtain fresh evidence before relying on it. Local-only reads must not trigger reconciliation.

For [[webhook#customer.updated]], reuse accepted facts only when they establish the complete summary and the original Customer's continued existence. Otherwise read local state by native Customer ID after acceptance. Never resolve a replacement Customer by public ID or make billing acceptance depend on notification enrichment.

## Failures and diagnostics

Keep the facts the owning operation needs to decide whether to continue. Preserve recovery evidence when mapping failures to public errors.

Use distinct internal Effect tags when callers must respond differently. Group checks that require the same response. Carry identifiers and recovery facts in typed fields. Derive messages from those fields. Never use message text to select recovery.

Translate recognized external failures at the integration boundary. Validate returned data separately. A malformed response is not evidence of an outage. Keep unexpected exceptions as defects and interruption as interruption. Retain relevant causes privately.

Map internal failures to [[billingApi#Shared errors]] only at the public boundary. Different internal failures can share one public code. Do not expose private details to distinguish them.

Check known tags before widening to an open provider interface. Map unknown failures safely. Classify a wrapped Purchase failure by its cause. Keep the known Purchase ID private for recovery: uncertain preparation can require lookup, while uncertain acceptance can permit continuation by ID. Multiple matches alone do not prove duplicate charges.

| Evidence                                                  | Required distinction                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Confirmed authority rejection                             | Only confirmed conflicts permit database reevaluation under [[storage#Jazz transaction acceptance]].             |
| Uncertain authority acceptance                            | Follow the owning workflow's uncertainty rules; missing evidence does not prove rollback.                        |
| Unknown provider execution                                | Apply the owning workflow's retry rules; preserve the original request where required.                           |
| Unavailable provider read                                 | The provider claim remains unverified. Assess local acceptance separately.                                       |
| Invalid facts, unsupported work, defects, or interruption | Preserve their meaning; do not convert them into business refusal or infer transient failure from a public code. |

[[webhookProcessing#Failure and continuation]] defines processing failures and redelivery. [[entitlement#Results and failures]] defines public results.

Keep private causes, credentials, raw bodies, and unfiltered provider errors out of public payloads and routine diagnostics. Use explicit safe classifications. Preserve primary and cleanup failures separately. Best-effort callback failure cannot undo accepted billing or reopen completed work.

## Jazz and deployment boundaries

Synza runs billing logic above Jazz. One application can run Synza in several processes without a separate Synza service.

The Jazz backend configures authentication, schema, migrations, permissions, and access to the database core. The core persists data and accepts transactions.

Synza uses Jazz storage and connection conventions. The host deploys the application. [[runtime#Runtime lifetime|Startup readiness]] does not deploy infrastructure or guarantee continued availability.

[[storage]] owns Jazz management, database sharing, and placement. [[deployment]] owns execution hosting. [[runtime]] owns configuration and startup obligations.

## Allowance responsibility

The host selects allowance terms. Synza decides and enforces their accounting outcomes. The payment provider remains responsible for remote billing.

[[entitlement]] owns consumption and resets; [[subscription#Change a Plan#Replacement allowances]] owns Fresh replacement. These accounting changes do not themselves change a fixed recurring provider charge.

## Responsibilities

Each actor has a distinct role in a billing operation.

| Actor                 | Responsibility                                                                       | Contract                             |
| --------------------- | ------------------------------------------------------------------------------------ | ------------------------------------ |
| Host                  | Authenticate, authorize, configure, and control exposed data.                        | [[authorization]], [[billingApi]]    |
| Synza                 | Decide billing outcomes, enforce accounting, and await supported webhook processing. | [[domain]], [[webhookProcessing]]    |
| Dedicated integration | Map resources and verify provider facts.                                             | [[boundaries#Provider coordination]] |
| Payment provider      | Execute remote billing.                                                              | [[stripe]]                           |
| Jazz                  | Store authoritative local state and accept related changes atomically.               | [[storage]]                          |
| Effect                | Coordinate execution, dependencies, and failures.                                    | [[boundaries#Execution layers]]      |
