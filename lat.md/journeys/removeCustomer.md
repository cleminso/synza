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
2. Complete [[stripe#Customer lifecycle|provider cleanup]], including pending purchases and scheduled work. Preserve the original operation and evidence across attempts.
3. Confirm all required cleanup, including outcomes that initially remained unknown. Late provider notifications do not restore access.
4. Accept deletion of the Customer and its owned billing records together. Only then report removal complete.

Deletion scope and later public-ID reuse follow [[customers#Removal|the Customer lifecycle contract]].

## Failure and reentry

Unfinished removal stays disabled. A timeout or provider failure does not restore the Customer or permit deleting evidence needed for recovery.

Use [[stripeExecution#Completion and recovery|completion matching and recovery]] for failed or uncertain work. Retry the same pending removal rather than issuing replacement effects. [[customers#Removal|Customers]] owns permitted activity and retained-record access during removal.

If final local acceptance is uncertain, reconcile whether deletion was accepted before reporting completion. [[billingApi#Interface completion|Billing API]] owns result and error encoding; this journey adds no public recovery API or promise of physical erasure.
