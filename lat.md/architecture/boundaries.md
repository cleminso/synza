# Boundaries

The host authorizes actions. Synza decides billing outcomes, integrations verify provider facts, providers execute remote billing, and Jazz accepts local changes.

## Table of contents

Read the trust boundary, then follow the owning contracts.

- [Trust boundary](#trust-boundary)
- [Execution layers](#execution-layers)
  - [Domain building blocks](#domain-building-blocks)
  - [Operation structure](#operation-structure)
- [Jazz and deployment boundaries](#jazz-and-deployment-boundaries)
- [Allowance responsibility](#allowance-responsibility)
- [Responsibilities](#responsibilities)

## Trust boundary

HTTP identification resolves the Customer. Trusted backend calls trust the host. The host controls action authorization and data exposure to untrusted clients.

[[billingApi#Customer resolution|Billing API]] owns entry-point details. [[authorization#Host boundary|Authorization]] owns action-permission responsibilities and [[authorization#Native data access|data-access boundaries]]. These details must preserve the trust boundary above.

## Execution layers

HTTP transport, billing execution, and storage are separate layers. Using Effect for billing does not require an Effect browser client or select a server router.

```text
Browser SDK
   → HTTP request
   → Synza HTTP handler
   → shared billing operation
   → Jazz / payment provider
```

| Layer               | Role                                                                             |
| ------------------- | -------------------------------------------------------------------------------- |
| Browser client      | Send commands and decode responses.                                              |
| HTTP handler        | Match routes, validate requests, apply host authorization, and encode responses. |
| Billing execution   | Use Effect to coordinate the shared billing logic, dependencies, and failures.   |
| Jazz                | Accept authoritative local state changes.                                        |
| Payment integration | Verify provider facts and request remote billing work.                           |

Trusted server calls bypass HTTP. The [[billingApi#Execution surfaces|Promise and Effect surfaces]] expose the same billing behavior, not separate implementations. The configured HTTP handler routes requests to those operations under [[billingApi#Client commands|Billing API]]. [[setup|Setup]] owns startup and admission; [[deployment|Deployment]] owns execution targets and their verification limits.

[[setup#Integration configuration and lifecycle#Package-integration interfaces|Setup]] owns integration-package API access.

Configured Synza binds core Customer and Subscription operations directly. Integrations supply capabilities, not replacement core commands. Direct Stripe subscription entry points delegate shared orchestration to core.

Customer binding follows `Synza → Synza setup → Stripe provider operations`. Provider work is optional. This shows ownership, not a mandatory setup step for every command.

Implement server billing operations once in Effect. The Promise surface executes those operations through a thin wrapper; it does not add a separate billing or transaction path. Domain contracts own business decisions. Effect coordinates execution, dependencies, and failures. [[storage#Jazz transaction acceptance|Storage]] owns authority acceptance and conflict handling.

### Domain building blocks

Use domain concepts to describe required behavior, not as a checklist. A responsibility does not need every building block. These concepts do not select Alchemy's runtime or an event-sourced store.

Responsibility, code role, operation type, and technical mechanism answer different questions. They do not select mandatory folders or file sets.

| Axis | Question | Examples |
| --- | --- | --- |
| Responsibility | Who owns these rules and outcomes? | Customers, Catalog, Subscriptions, Allowances |
| Code role | What does the code do? | Model and rules, orchestration, storage, boundary adaptation |
| Operation type | What work is performed? | Command, query, observation, reconciliation |
| Technical primitive | What mechanism supports the work? | Serializable transaction, receipt, request step, claim, revision, scope |

| Concept | Use in Synza |
| --- | --- |
| Model | Domain types, invariants, and decisions in business terms. A model needs neither a base class nor a runtime registry. |
| Command | A state-changing intent implemented by an operation. A command file does not require a message envelope, dispatcher, or command bus. |
| Aggregate | A consistency boundary for related facts and rules. Choose it from invariants, not one class or table per business noun. |
| Event | An accepted business fact. Keep it separate from provider notifications ([[stripeNotifications]]) and host callbacks ([[appEvents]]). Their contracts own verification and delivery. |
| View or query | A result derived from accepted billing state. Reading Jazz state does not require a separate event-derived store. |
| Projection | A stored read model derived from accepted changes. Add one only for a concrete read requirement; its name establishes no replay or delivery guarantee. |
| Policy | A business rule. Use decision functions for pure rules. An event-triggered policy processor is a separate execution responsibility. |
| API | Caller-facing input, result, and error contracts over shared operations. [[billingApi]] owns these contracts. |
| Observation | Obtain and record selected provider facts without requesting a provider mutation. Identity and ownership checks do not make an observation proof of settlement or access. See [[billingReads#Financial responsibilities]]. |
| Evidence | Facts used to establish a specific claim, such as applied terms or an accepted provider payment outcome. [[provider#Verification and uncertain outcomes]] owns integration obligations. |
| Verification | Check whether evidence establishes the required claim. Observations also require verification of identity, ownership, and completeness. |
| Reconciliation | Revisit retained intent and state using available evidence, then determine permitted local changes. See [[reconcileSubscription]] and [[stripeExecution]]. |
| Acceptance | Confirm related local changes at the Jazz authority after checking the relevant conditions. Provider calls stay outside database-only retries. See [[storage#Jazz transaction acceptance]]. |
| Orchestration | Coordinate facts, decisions, provider work, and local acceptance in the order required by an operation. This requires no generic workflow engine. |
| Storage and persistence | Read and retain billing state and recovery evidence. Persistence alone proves neither authority acceptance nor production durability. [[storage]] owns database access and resource ownership. |

An observation can refresh local facts. Synchronization must state its direction; [[provider#Customer synchronization|Customer synchronization]] sends accepted local profile details to the provider. Neither term substitutes for reconciliation.

Pure decision functions use supplied facts and return decisions or refusals without database or provider I/O. Effect operations obtain facts and coordinate execution under the layers above. [[storage#Jazz transaction acceptance|Storage]] owns atomic acceptance; [[provider#Verification and uncertain outcomes|integrations]] own provider evidence.

Core Subscriptions owns purchase transition policy, admission, captured-intent replay, and selection orchestration. Its integration boundary supplies normalized facts and transaction-local storage operations. Provider continuation runs after local acceptance, outside database-only retries.

The Stripe adapter maps existing integration records to this boundary. Stripe retains request identity, SDK calls, evidence verification, notifications, and provider recovery. This ownership split changes neither storage nor the public billing contract.

### Operation structure

Keep an operation's contract and decisions easy to find. The following reading order is optional; it does not require extra files, classes, or exported types.

1. Input and result types.
2. Owned errors.
3. Exported operation.
4. Private decision functions and execution helpers.

Keep helpers near their callers when that reads better. Export a decision when another caller needs the same rule. Separate domain decisions from I/O, not into a required set of template classes.

## Jazz and deployment boundaries

Synza runs billing logic above Jazz. One application integration can include several processes without a separately operated Synza service.

The Jazz backend configures authentication, schema, migrations, permissions, and access to the database core. The core persists data and accepts transactions. A Jazz facade or database handle is not the core itself.

Synza reuses Jazz storage and connection conventions. It does not replace database hosting. A Synza platform adapter supplies integration and entrypoint wiring; the platform runs the processes. Asynchronous creation follows [[setup#Integration configuration and lifecycle#Synza lifecycle|startup conditions]]; it does not register application deployment infrastructure or guarantee continued worker availability.

[[storage|Storage]] owns Jazz management, database sharing, and placement. [[deployment|Deployment]] owns processor hosting and activation. [[setup|Setup and lifecycle]] owns configuration and startup obligations.

## Allowance responsibility

The host selects allowance terms. Synza decides and enforces their accounting outcomes. The payment provider remains responsible for remote billing.

See [[billingApi#Allowance configuration|host configuration]] and [[allowances#Renewal|renewal]]. Local allowance renewal and replacement do not change a fixed recurring provider charge; [[catalog#Pricing, currency, and amount units|pricing]] remains separate.

## Responsibilities

These responsibilities are assigned. Remaining behavior decisions stay in their owning topics.

| Actor                 | Responsibility                                                                        | Contract                        |
| --------------------- | ------------------------------------------------------------------------------------- | ------------------------------- |
| Host                  | Authenticate, authorize, configure, and control exposed data.                         | [[authorization]], [[billingApi]]     |
| Synza                 | Decide billing outcomes and enforce accounting. Own internal processing and recovery. | [[domain]], [[stripeExecution]] |
| Dedicated integration | Map resources and verify provider facts.                                              | [[provider]]                    |
| Payment provider      | Execute remote billing.                                                               | [[stripe]]                      |
| Jazz                  | Store authoritative local state and accept related changes atomically.                | [[storage]]                     |
| Effect                | Coordinate execution, dependencies, and failures.                                     | [[billingApi#Execution surfaces]]     |
