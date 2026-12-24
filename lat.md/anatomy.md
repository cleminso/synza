# Synza anatomy

Synza is a server-owned billing library with a typed client SDK. The SDK describes what a caller can request. The server determines what the caller may do and what the result proves.

## Contents

The operation and domain matrices show how far a change can reach.

- [Server-owned libraries with typed client SDKs](#server-owned-libraries-with-typed-client-sdks)
- [Synza execution](#synza-execution)
- [Subscription workflows](#subscription-workflows)
- [Lifecycle and execution](#lifecycle-and-execution)
- [Commercial constraints](#commercial-constraints)
- [Dependency lifetimes](#dependency-lifetimes)
- [Execution models](#execution-models)
- [Scope by operation](#scope-by-operation)
- [Domain relationships and change impact](#domain-relationships-and-change-impact)

## Server-owned libraries with typed client SDKs

The host configures Synza on the server. The browser needs the public contract, not a copy of the server.

```text
Configuration + operation declarations
  ├── Public types → Typed client SDK
  └── Initialized server application

Entry points
  ├── Host code → Trusted method
  └── Client SDK → HTTP → Public route
  ↓
Shared operation logic
  ├── Storage
  ├── External services
  └── Host callbacks
  ↓
Public result or failure
```

Two connections cross the client boundary. At **compile time**, types describe valid calls. At **runtime**, the SDK sends data to an endpoint. A type cannot register a route, authorize a request or validate a response.

| Responsibility        | What the library provides                         | What the host supplies                              |
| --------------------- | ------------------------------------------------- | --------------------------------------------------- |
| Configuration         | Supported options and defaults                    | Application policy and integrations                 |
| Initialization        | Resource acquisition, sharing and cleanup         | Configuration and application lifetime              |
| Operation declaration | Inputs, results and exposure                      | The intent to execute                               |
| Context               | Access to initialized dependencies                | Request-specific facts                              |
| Authorization         | A point to admit or refuse an action              | Identity and permission decisions                   |
| Execution             | Coordination of reads, decisions and effects      | Any decisions reserved for the host                 |
| Provider integration  | Translation between application and provider data | Account configuration and credentials on the server |
| Results and errors    | Public outcomes and safe failure information      | How to present or continue the outcome              |
| Typed SDK             | Call signatures, transport and response handling  | The server type and endpoint location when needed   |

## Synza execution

`createSynza` resolves configuration and binds server methods. The runtime opens storage and connects the provider on demand. A trusted call does not make an HTTP request to its own server.

```text
Trusted host → Promise or Effect → Decode authorized input ──┐
Browser → SDK → HTTP checks → Decode → Host authorization ───┴→ Shared operation

Shared operation → Establish facts → Decide → Check authorization for the actual effect
  ├── Read → Return summary
  ├── Local change → Accept in Jazz → Confirm
  └── Paid Subscription → Follow the paid command sequence below
```

The application coordinates the call. Core owns commercial policy. The integration coordinates paid execution. Jazz confirms local acceptance. Effect expresses execution, dependencies and failures; it adds no business layer.

| Surface           | Example                                         | Caller receives                                  |
| ----------------- | ----------------------------------------------- | ------------------------------------------------ |
| Trusted server    | `billing.report({ customerId, featureId })`     | Usage result or `SynzaError`                     |
| Browser           | `billingClient.purchase({ planId, requestId })` | Purchase status and any required interaction     |
| Provider delivery | Stripe sends a payment event                    | Processing acknowledgment, not a Purchase result |
| Host notification | `customer.updated`                              | A best-effort summary after an accepted change   |

[[billingApi#Execution surfaces]] describes the calls. [[boundaries#Application composition]] explains how Core and the integration share work.

## Subscription workflows

Follow one [[subscription#Subscription command decisions|commercial decision]] through the operation. These sequences show responsibilities, not mandatory functions or separate transactions.

| Selected work | Sequence |
| --- | --- |
| Unchanged | Check conflicting work where required → Return without new effects |
| Local Free | Select and activate in one transaction → Confirm → Notify if changed |
| Paid Start | Resolve route → Reserve selection and binding → Confirm → Create payment |
| Immediate Upgrade | Verify source, Schedule and payment support → Reserve replacement and binding → Confirm → Update |
| Scheduled Change | Verify control and boundary → Reserve → Confirm → Establish Schedule ownership before editing → Verify the edit |
| Cancel | Verify the agreement and outstanding work → Confirm End without changing the Free selection or withdrawing an applied target |
| Paid to Free | Reject a conflicting commitment, including an applied target awaiting activation → Confirm End with the authorized Free version |
| Resume | Identify the confirmed End or Change → Clear or withdraw only permitted intent, or return unchanged |
| Unfinished payment | Load the original terms and binding → Inspect the original payment or adjustment → Never create a second obligation |

```text
Paid command → New execution or recovery ─────────────────────┐
Delivery → Verify signature → Identify original obligation ───┴→ Verify evidence
  ↓
One Jazz transaction for acceptance
  ├── Recheck owner, obligation, competing work and evidence freshness
  ├── Core accepts commercial effects, grants and required Activity
  ├── Integration records provider facts and checks Invoice ownership
  └── Delivery only: complete the receipt with all required effects
  ↓
Authority confirms → Notify accepted changes → Return outcome or acknowledge
```

Use [[boundaries#Provider coordination]] for ownership and [[webhookProcessing#Receipt and effect acceptance]] for unresolved deliveries. An independent restriction or verified reference can survive incomplete evidence without completing the receipt.

## Lifecycle and execution

The command selects work. Evidence can arrive through that command, another operation or a delivery. The origin does not change the commercial rule.

| Evidence | Existing assignment | Target |
| --- | --- | --- |
| Payment recovery in progress | Preserve accepted eligibility. Do not restore. | Do not activate. |
| Verified restriction | Stop access even if replacement payment is unresolved. | Payment alone cannot activate it. |
| Eligible status with matching source terms | Check cutoff and succession before restoration. Keep consumption and reset anchors. | Verify target application and required payment separately. |
| Scheduled target applied but not eligible | Cancel can establish End. Resume can clear that End. | Neither withdraws the applied target. Preserve the cutoff on activation. |

See [[subscription#Renewal and payment failure]], [[subscription#Scheduled activation]] and [[stripe#Verification by operation]]. The integration verifies which terms apply. Core decides the consequences for each assignment.

## Commercial constraints

A Checkout URL tells the Customer where to continue. It does not prove payment or grant access.

| Engineering concern | Commercial constraint                            | Effect on the design                                                          |
| ------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------- |
| Identity            | The host controls public Customer ID reuse       | Financial obligations and late events retain the original native owner        |
| Authorization       | Selecting a Plan can withdraw another commitment | The selected transition can require additional permission                     |
| Input               | A retry can refer to an older offer              | Retained terms can matter more than the current catalog                       |
| Persistence         | A local commit can still be rejected             | Success depends on authority confirmation                                     |
| Recovery            | A lost response can conceal a charge             | Continuation identifies existing work rather than creating another obligation |
| Delivery            | Events can repeat or arrive out of order         | Evidence is evaluated against current ownership and accepted state            |

## Dependency lifetimes

The scope of a fact determines when it can be reused. A transaction retry is a new attempt, not a new caller intent.

| Lifetime            | Examples                                              | What changes on a local retry?                                                 |
| ------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------ |
| Application         | `BillingContext`, tables, catalog, connected provider | The same resources remain available                                            |
| Request             | Authorized profile, approved destinations             | Host admission does not run again                                              |
| Operation           | Original target, reserved terms, recovery identity    | Established identity survives; mutable conditions can invalidate the selection |
| Transaction attempt | `tx`, current balance, decision instant               | A fresh attempt reads and decides again                                        |

These lifetimes need not form a hierarchy. One publication approval can cover several independent transactions. A later webhook arrives in a different request and can recover the original Purchase from stored facts.

## Execution models

The difference is what establishes the requested result. A single operation can combine local, remote and coordinated work.

```text
Local · Report
  Read allowance → Decide → Deduct or refuse
  ↓
  Confirm → Return usage result

Remote · Customer Portal (planned)
  Approve destination and access
  ↓
  Resolve Customer and provider association
  ↓
  Create session → Return URL

Coordinated · New paid Purchase
  Reserve terms and payment route → Confirm reservation
  ↓
  Dispatch payment → Verify settlement
  ↓
  Accept payment and grants together → Confirm
```

The Purchase sequence shows successful settlement. A pending payment or required interaction can return control to the caller before settlement. [[purchase#Handle uncertain payment]] explains continuation.

```text
Transaction callback returns
  ↓
Local commit
  ↓
Await authority confirmation
  ├── Accepted → Return confirmed result
  ├── Confirmed conflict → Retry local work within limits
  ├── Other rejection → Return failure
  └── No reliable verdict → Acceptance remains unknown
```

The Jazz Effect helper waits for [[storage#Jazz transaction acceptance|authority confirmation]]. A missing verdict does not prove rollback. Another [[reportUsage|Report]] can deduct again. Another explicit [[openCustomerPortal|Portal request]] can create an independent session.

[[publishCatalog|Catalog publication]] has a different shape. One host decision can produce several independently accepted outcomes.

```text
Preview → Host approval → Sync
  ↓
Publish Plans in declaration order
  ├── Free Plan → Accept version → Ready
  ├── Paid Plan → Accept version → Accept each missing Price mapping
  └── Paid Plan → Publication outcome uncertain
  ↓
Stop on required failure. Keep accepted work. Preview again to see missing choices.
```

## Scope by operation

Similar method calls can involve different systems. This comparison includes conditional work, not a list of mandatory stages.

| Concern          | Report                    | Portal (planned)                    | Purchase                                          | Publication                      |
| ---------------- | ------------------------- | ----------------------------------- | ------------------------------------------------- | -------------------------------- |
| Caller           | Server                    | Server or browser                   | Server or browser                                 | Server or planned CLI            |
| Customer         | Existing                  | HTTP can initialize                 | HTTP can initialize for new work                  | None                             |
| Host decision    | Authorize usage           | Permit management                   | Permit purchase                                   | Approve preview                  |
| Destinations     | None                      | Return URL                          | Checkout when applicable                          | None                             |
| Provider work    | None                      | Session and any missing association | Payment or recovery when needed                   | Paid offers and display updates  |
| Local acceptance | Usage decision            | Customer setup if needed            | Reservation, evidence and grants                  | Versions and individual mappings |
| Lost result      | No automatic resubmission | Explicit new session                | Recover by request or Purchase ID, not Plan alone | Resume unresolved choices        |

## Domain relationships and change impact

These arrows show which business facts other decisions use. They do not represent source imports or a fixed call order.

```text
Customer identity
  ├── Assignments
  ├── Purchases
  └── Provider associations

Catalog terms
  ├── Subscription eligibility
  └── Accepted Purchases
  ↓
Entitlements → Check / Report

Provider facts
  ├── Verified payment and lifecycle evidence
  │   └── Billing decisions
  └── Invoice and Payment Method observations
      └── Local lists
```

| Change area                                                         | Direct effect                        | Downstream implications                                   |
| ------------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------- |
| [Catalog](domain/catalog.md)                                        | Offer identity and publication       | Historical pricing, retained mappings and grant terms     |
| [Customer lifecycle](architecture/customerLifecycle.md)             | Ownership and provider association   | Deletion, replacement Customers, retries and late events  |
| [Subscription](domain/subscription.md)                              | Current assignment and future intent | Access, reset periods, summaries and notifications        |
| [Purchase](domain/purchase.md)                                      | Payment attribution and acceptance   | Duplicate grants, Activity and continuation               |
| [Entitlement](domain/entitlement.md)                                | Effective allocations                | Agreement between summaries, access checks and deductions |
| [Payment Methods](domain/customer.md#observe-saved-payment-methods) | Instrument and default display       | A displayed default cannot establish charge readiness     |
| [Invoice](domain/invoice.md)                                        | Finalized display history            | Payment attribution still needs independent evidence      |
| [Host notifications](interfaces/webhook.md#handler-execution)       | Dispatch and payload preparation     | Callback failure cannot reverse acceptance                |
