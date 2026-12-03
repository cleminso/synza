# Remove a customer

An authorized host requests removal of an existing Customer. Synza disables new activity, completes provider cleanup, and deletes local Customer billing records.

## Table of contents

Follow the local acceptance and provider boundaries before reporting completion.

- [Request and admission](#request-and-admission)
- [Execution flow](#execution-flow)
- [Failure and reentry](#failure-and-reentry)

## Request and admission

The host authenticates and authorizes removal before Synza accepts changes. [[customers#Removal|Customers]] owns deletion scope, allowed activity, and public-ID reuse.

Apply the [[customers#Removal|removal admission rules]]. An existing pending removal continues its original operation; completed removal follows the [[billingApi#Server-only Customer methods|missing-Customer result]].

## Execution flow

Local removal acceptance and remote cleanup are separate steps; neither implies completion of the other.

1. Accept durable `removalId` under [[storage#Customer removal acceptance|Storage]]. New local actions must observe the restriction.
2. Verify the exclusive provider Customer association and account and mode. Resolve an unknown original Customer creation without creating a replacement.
3. Delete the known Stripe Customer directly under [[stripe#Customer lifecycle#Customer removal|Stripe removal]]. Do not discover or close Checkout Sessions or schedules first.
4. Keep verified scoped deletion or explicit absence in memory through the [[provider#Customer removal capability|prepared database-only callback]]. No durable deletion checkpoint or intermediate purchase closure is used.
5. Recheck the callback's identity, scope, ownership, and orphan-work conditions. Delete provider-owned rows and core-owned records in one final transaction under [[storage#Customer removal acceptance|Storage]]. Only then report completion.

Deletion scope and later public-ID reuse follow [[customers#Removal|the Customer lifecycle contract]].

## Failure and reentry

Unfinished removal stays disabled. A timeout or provider failure does not restore the Customer or permit deleting evidence needed for recovery.

Authorized `deleteCustomer` reentry continues the retained `removalId`. After a crash, repeat scoped idempotent DELETE or GET while the association remains retained. No autonomous removal continuation is promised. [[stripeExecution#Customer removal coordination|Removal coordination]] owns notification no-ops; notifications do not perform removal.

[[customers#Removal|Customers]] owns permitted activity and retained-record access during removal.

Removal does not wait for known-target purchase or profile senders, or reconstruct commercial history. Normal purchase recovery remains unchanged.

If final local acceptance is uncertain, reconcile whether deletion was accepted before reporting completion. [[billingApi#Interface completion|Billing API]] owns result and error encoding; this journey adds no public recovery API or promise of physical erasure.
