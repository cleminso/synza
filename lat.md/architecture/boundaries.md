# Boundaries

The host authorizes actions. Synza decides billing outcomes, integrations verify provider facts, providers execute remote billing, and Jazz accepts local changes.

## Table of contents

Read the trust boundary, then follow the owning contracts.

- [Trust boundary](#trust-boundary)
- [Execution layers](#execution-layers)
- [Application composition](#application-composition)
- [Commercial representations](#commercial-representations)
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

A command requests a change. A [[webhook|provider delivery]] supplies observations. Neither is an accepted business fact. [[webhook#Register handlers|Host callbacks]] report accepted changes. A stored projection needs a specific read requirement and separate replay and delivery guarantees.

Verify observation identity, ownership and completeness. An [[invoice|Invoice]] observation can refresh a local record without proving settlement or access. [[stripe#Verification by operation]] defines evidence for each claim. Synchronization can also run in the other direction: [[stripe#Customer synchronization]] sends accepted local profile details to Stripe.

## Application composition

Core owns billing decisions. Integrations supply provider evidence. See the [[cookbook]] for implementation choices.

- `synza` owns public methods, HTTP ingress, request resolution, local workflows and billing acceptance rules. Integrations coordinate paid execution and compose Core operations with provider records in one Jazz transaction. Core uses no provider SDK types, credentials, or notification variants.
- The host supplies one payment provider. `synza` defines operation contracts and does not import an integration. `@synza/stripe` uses `synza/provider` and owns Stripe requests, verification, webhook processing and provider records.
- The integration combines the table declarations. The coordinator passes one Jazz transaction to billing and provider operations for [[storage#Acceptance composition]]. Neither participant opens a nested transaction.
- Entry points adapt authorized inputs and results for shared operations. Trusted calls do not depend on automatic HTTP setup.
- Separate decisions from I/O. Effect obtains facts, reads the relevant clock, generates identities and coordinates I/O.
- Decode the required facts. Check ownership, settlement, eligibility, and freshness separately from data format. Distinguish unknown values from absent values. Keep omission, preservation, replacement, and clearing distinct.

Each operation determines when provider work is required. A [[storage#Jazz transaction acceptance|database retry]] cannot refresh provider facts. Keep provider requests and host callbacks outside retries.

The [[runtime#Runtime lifetime|runtime]] acquires stable dependencies in one scope. The private `BillingContext` makes them available to shared operations. Pass each call's facts, transactions, evidence, and mutable progress explicitly. Keep them out of shared state. Preserve the call's tracing, interruption, and execution context.

Keep dependencies acyclic. Core completion does not call selection; provider synchronization reads accepted Customer facts rather than invoking Save. [[webhook#Handler execution|Notifications]] use accepted values or read-only summaries, not maintenance queries or configured facades.

When a caller supplies a transaction, package APIs must use it instead of starting another.

Declaration entry points preserve the same declaration meaning under [[catalog]]. Branding and registration are implementation choices under [[catalog#Validate declarations]]. Public summaries remain compatibility projections, not internal policy inputs.

## Commercial representations

Use one canonical representation per business concept. Give each business decision one owner. Consumers use established values directly and call the owner for shared rules.

Use [[storage#Jazz records and queries|generated or query-derived Jazz records]] directly when they contain the required facts. The domain owns their commercial meaning. It does not need a separate copy of the data to own the rule.

Establish a fact where its owner first has sufficient evidence. State what the result proves and how long the proof holds. Establish immutable terms once for the selected identity. Recheck mutable conditions at the decision that depends on them.

| Question | What the owner establishes | What the consumer can rely on |
| --- | --- | --- |
| Is the selection reportable? | Subscription checks the lifecycle fields and whether the version requires a complete billing cycle or no cycle. | Customer can report the confirmed selection. This does not establish payment readiness. |
| Does this target refer to this source? | Subscription checks the source reference and common Customer. | The records are related. The integration still checks the execution binding. Core still decides whether to replace the source. |
| Which commitment may the command withdraw? | Core identifies the authorized effect and the relevant local selection. | The integration verifies provider control and application. It does not infer the requested effect from nullable billing fields. |
| Can this assignment contribute to a balance? | Subscription establishes accepted eligibility and cutoff. Entitlement evaluates these with allocation and accounting facts. | The result applies to that evaluation. It does not authorize a later deduction. |

| When | Required boundary |
| --- | --- |
| Consumers need different fields | Use the established value directly. A narrower input type does not require a copy. Translate only at a boundary that requires it, such as a provider protocol or storage format. |
| Several consumers reconstruct a missing fact | Check the producer first. Extend its value if the fact shares its meaning, authority and lifetime. Otherwise compose the existing values. |
| Consumers ask different questions | Keep the fact with its owner. Distinguish assignment, eligibility and effective access. |
| A decision selects one branch | Use control flow unless the decision must be retained, communicated or independently verified. Consumers must not decide the authorized intent again. |
| A commitment must survive interruption | Retain the authorized identity and exact terms. Recover from stored facts, not the current offer. |
| A fact can change | Recheck it where it affects consistency. Reject a changed owner or commercial effect. |
| A new representation seems necessary | Identify the distinct concept, identity, invariant, authority or lifetime. A new caller alone is insufficient. |

One representation does not require one database query, one object for the whole domain or one result type for every operation. See [[data-model#Commercial values]].

## Provider coordination

Core owns commercial decisions and local acceptance. Integrations establish provider support, execute authorized changes, verify evidence and reconcile uncertain outcomes. Never substitute a different outcome for an unsupported request.

Execution establishes what happened. Core applies the same lifecycle rule to equivalent evidence regardless of which workflow obtained it. Keep transaction preparation, retries and deferred execution out of business interfaces unless a named consistency guarantee requires them.

| Question | Owner | Limit |
| --- | --- | --- |
| Which transition and exact terms apply? | Core selects. The application obtains host authorization for the actual effect. | Stripe does not repeat selection. Local Free activation needs no payment integration. |
| What is reserved? | Core defines the commercial checks and writes. The integration coordinates paid work and records the binding atomically with the reservation. | A reservation identifies intent. It does not prove dispatch, payment or activation. |
| What did the provider do? | The integration executes or recovers the original operation, including required checkpoints. | Keep SDK objects and provider protocols outside Core. A displayed `billingStatus` does not decide access. |
| What does the evidence prove? | The integration verifies ownership, applied terms, attributable payment and lifecycle facts separately. | Do not infer target payment from source renewal or eligibility from payment. |
| What changes commercially? | Core applies the same acceptance operation for commands and deliveries. | The integration composes Core effects and provider records in one Jazz transaction. Use the supplied transaction for [[webhookProcessing#Receipt and effect acceptance]]. |
| What does the caller receive? | The integration returns the outcome or required interaction. It reports accepted changes to the application before further payment interaction, or with the result after dependent renewal work. The application notifies and maps the public result. | Follow [[webhook#Handler execution]] even if later work fails. A delivery acknowledges processing, not a replayed command. |

Reservation, provider checkpoints and final acceptance prove different facts. Preserve [[storage#Acceptance composition|atomic changes]] and independently verified restrictions. An external response cannot confirm local acceptance.

Keep commercial permission separate from provider capability even when both checks reject the same input. For example, [[subscription#Change a Plan#Paid change admission]] permits a trial change only at a supported boundary. [[stripe#Subscription operations]] requires Stripe to verify that boundary on the actual agreement. Neither check replaces the other. Do not apply new-work admission to recovery.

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

Use [[subscription#Subscription command decisions]] to distinguish admission from continuation. [[stripe#Operation identity and correlation|Discovery]] finds candidates for reconciliation. It cannot repair missing authorization or establish commercial acceptance.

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
| Confirmed authority rejection                             | Only confirmed conflicts permit database reevaluation under [[storage#Jazz transaction acceptance]]. An unhandled `JazzWriteRejected` maps to `INTERNAL_ERROR`, not a lost verdict or commercial conflict. |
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
