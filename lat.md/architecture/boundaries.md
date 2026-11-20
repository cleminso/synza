# Boundaries

The host authorizes actions. Synza decides billing outcomes, integrations verify provider facts, providers execute remote billing, and Jazz accepts local changes.

## Table of contents

Read the trust boundary, then follow the owning contracts.

- [Trust boundary](#trust-boundary)
- [Execution layers](#execution-layers)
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

Trusted server calls bypass HTTP. The [[billingApi#Execution surfaces|Promise and Effect surfaces]] expose the same billing behavior, not separate implementations. [[billingApi#Client commands|Billing API]] owns browser transport and routes. Server router selection remains implementation work. This model explains the target architecture; it does not verify runtime support.

Implement server billing operations once in Effect. The Promise surface executes those operations through a thin wrapper; it does not add a separate billing or transaction path. Domain contracts own business decisions. Effect coordinates execution, dependencies, and failures. [[storage#Jazz transaction acceptance|Storage]] owns authority acceptance and conflict handling.

Effect HTTP APIs remain an implementation candidate for the HTTP boundary, not a selected router. They do not require trusted server calls to use HTTP internally.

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
