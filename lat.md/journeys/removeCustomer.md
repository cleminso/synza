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

1. Accept durable removal intent under [[storage#Customer removal acceptance|Storage]]. New actions must observe the restriction before billing effects.
2. Establish creator outcomes and necessary sender proof. Complete current-attempt discovery and every page under [[stripe#Customer lifecycle#Customer removal|Stripe removal]].
3. Close known open Checkout Sessions and active or not-started schedules, with final invoicing and proration disabled. Retain targets and outcomes in cleanup steps and preserve operation ownership links.
4. Confirm prerequisites, then durably admit the original Customer DELETE. This request is the restart barrier, not proof of deletion.
5. Verify scoped Customer deletion. No universal post-DELETE Subscription GET or commercial-history reconstruction is required.
6. Recheck unchanged native Customer identity and `removalId`, then accept deletion of the Customer and its owned billing records together. Only then report completion.

Deletion scope and later public-ID reuse follow [[customers#Removal|the Customer lifecycle contract]].

## Failure and reentry

Unfinished removal stays disabled. A timeout or provider failure does not restore the Customer or permit deleting evidence needed for recovery.

Use [[stripeExecution#Completion and recovery|completion matching and recovery]] for failed or uncertain work. Retry the same pending removal rather than issuing replacement effects. [[customers#Removal|Customers]] owns permitted activity and retained-record access during removal.

Before DELETE admission, an incomplete discovery attempt must complete discovery and pagination before proceeding. After admission, verify or resend the original idempotent DELETE without rediscovery. Cleanup does not recheck purchase commercial terms; purchase acceptance retains that verification.

If final local acceptance is uncertain, reconcile whether deletion was accepted before reporting completion. [[billingApi#Interface completion|Billing API]] owns result and error encoding; this journey adds no public recovery API or promise of physical erasure.
