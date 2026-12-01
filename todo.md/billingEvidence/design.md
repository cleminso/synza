# Billing evidence redesign

This scope covers payment outcomes, invoice reads, and source preparation. [Stripe execution](../stripeExecution.md#remote-mutation-recovery) tracks implementation and acceptance.

## Contents

- [Approved scope](#approved-scope)
- [Retained boundaries](#retained-boundaries)

## Approved scope

The owning contracts define each part of the redesign.

| Scope | Owning contract |
| --- | --- |
| Provider payment outcome | [Payment evidence](../../lat.md/interfaces/stripe.md#payment-coverage-evidence) |
| Basic invoice API | [Financial reads](../../lat.md/interfaces/billingReads.md#financial-reads) |
| Prepared source and native columns | [Coordination](../../lat.md/architecture/stripeExecution.md#subscription-change-coordination) and [representation](../../lat.md/architecture/stripeSchema.md#representation-status) |

## Retained boundaries

The owning contracts retain recovery and access constraints.

- [Webhook recovery](../../lat.md/architecture/stripeExecution.md#processing-and-recovery-decisions) preserves signed history, receipt identity, and claim checks.
- [Upgrade closure](../../lat.md/interfaces/stripe.md#subscription-operations) retains required payment-allocation reads.
- [Payment acceptance](../../lat.md/domain/subscriptions.md#qualifying-settlement) owns trial, invoice-free upgrade, refund, and dispute limits.
- [Scheduled activation](../../lat.md/domain/subscriptions.md#scheduled-activation-without-grace) retains the no-grace rule.

Use the [fresh-store baseline](../../lat.md/architecture/schema.md#embedded-json-encoding). Migration and legacy compatibility are outside scope.
