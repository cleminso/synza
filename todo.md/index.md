# Implementation guide

Use this index for open work and work method. Closed ledgers retain historical evidence.

## Contents

Follow the owners, open work, and method below.

- [Document owners](#document-owners)
- [Open work](#open-work)
- [Work method](#work-method)

## Document owners

[Lat](../lat.md/lat.md) owns contracts and unresolved decisions. Responsibility ledgers own scope, tasks, dependencies, and verification evidence. Link to those owners rather than copy their content here.

## Open work

## Work method

Work by responsibility across packages, using checkable steps.

- **Scope:** the approved consumer outcome, including required integration and verification.
- **Step:** a checkable part of the scope.
- **Package:** the implementation location, chosen by ownership and dependencies.
- **Done:** the outcome meets its contracts through usable interfaces, with verification evidence.

Follow the [architecture boundaries](../lat.md/architecture/boundaries.md), including [core operation binding](../lat.md/architecture/boundaries.md#execution-layers). A step may cross packages without changing responsibility ownership.

Link unresolved decisions from affected work. Missing implementation is unfinished work, not automatically a blocker.
