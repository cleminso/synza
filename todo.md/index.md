# Implementation guide

Use this index for focus order and work method. Ledgers track progress.

## Contents

Follow the owners, order, and method below.

- [Document owners](#document-owners)
- [Focus order](#focus-order)
- [Work method](#work-method)

## Document owners

[Lat](../lat.md/lat.md) owns contracts and unresolved decisions. Responsibility ledgers own scope, tasks, dependencies, and verification evidence. Link to those owners rather than copy their content here.

The [architecture refactor record](architectureRefactor.md) captures cross-responsibility agreements, audit evidence, and execution guidance. Feature tasks remain in their existing ledgers.

## Focus order

Use this order for the main work focus.

1. [Catalog](catalog.md)
2. [Customers](customers.md)
3. [Allowances](allowances.md)
4. [Subscriptions](subscriptions.md) and [Stripe execution](stripeExecution.md) together
5. [Setup](setup.md)
6. [Billing API](billingApi.md)

This is not a sequence of independent completion gates. Bring supporting work forward when needed, retain its existing owner, and obtain approval before expanding scope.

## Work method

Work by responsibility across packages, using checkable steps.

- **Scope:** the approved consumer outcome, including required integration and verification.
- **Step:** a checkable part of the scope.
- **Package:** the implementation location, chosen by ownership and dependencies.
- **Done:** the outcome meets its contracts through usable interfaces, with verification evidence.

Follow the [architecture boundaries](../lat.md/architecture/boundaries.md), including [core operation binding](../lat.md/architecture/boundaries.md#execution-layers), and package dependency direction. A step may cross packages without changing responsibility ownership.

Link unresolved decisions from affected work. Missing implementation is unfinished work, not automatically a blocker.
