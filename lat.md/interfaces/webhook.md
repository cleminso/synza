# Webhooks and host handlers

Synza processes Stripe webhooks and reports accepted commercial occurrences and state changes to hosts.

## Contents

Mount the webhook route and register optional host handlers.

- [How it works](#how-it-works)
- [Register handlers](#register-handlers)
- [Commercial occurrences](#commercial-occurrences)
- [customer.updated](#customerupdated)
- [invoice.updated](#invoiceupdated)
- [Wildcard handler](#wildcard-handler)
- [When handlers run](#when-handlers-run)
- [Webhook route](#webhook-route)
- [Local development and retry](#local-development-and-retry)
- [Duplicates, ordering, and retries](#duplicates-ordering-and-retries)
- [Failure results](#failure-results)
- [Handler execution](#handler-execution)
- [Handler delivery](#handler-delivery)
- [Handler examples](#handler-examples)
- [Handler return values](#handler-return-values)
- [Supported events](#supported-events)
- [What Synza updates](#what-synza-updates)
- [Acceptance scenarios](#acceptance-scenarios)
- [Scope limits](#scope-limits)

## How it works

`billing.handler` authenticates Stripe deliveries under [[webhookProcessing#Delivery verification]]. [[webhook#Supported events]] identifies possible work. [[stripe#Verification by operation]] defines the evidence for each outcome.

Host handlers receive public Synza data, not Stripe events. Local commands can invoke them without a webhook.

## Register handlers

Supply an optional `on` map in server configuration. Register named handlers or use `*` for all Synza notifications.

Use handlers for optional logging, refresh hints, or host projections that can recover through normal reads. Do not rely on handlers alone for access enforcement, required provisioning, accounting, or required messages.

```ts
const on = {
  "customer.updated": ({ payload }) => {
    for (const subscription of payload.subscriptions) {
      console.log(
        payload.customerId,
        subscription.planId,
        subscription.phase,
        subscription.billingStatus,
      );
    }
  },
  "invoice.updated": ({ payload }) => {
    invalidateInvoiceList(payload.customerId, payload.invoice.invoiceId);
  },
  "*": ({ event }) => {
    console.log(event.name, event.payload.customerId);
  },
};
```

## Commercial occurrences

For each newly accepted [[activity#Activity kinds|occurrence]], attempt one notification with the same name. Named handlers receive `{ payload }`. A notification describes the accepted facts, not a later snapshot or a Stripe delivery.

Each payload includes `occurrenceId` (Activity ID), `recordedAt`, `customerId` (host identifier) and `synzaCustomerId` (original Customer row ID). Use `synzaCustomerId` to distinguish lifetimes when the host reuses `customerId`. Do not expose raw storage details, credentials or delivery evidence.

| Name | Additional facts |
| --- | --- |
| `customer.created`, `customer.deleted` | None. Delete does not imply individual Subscription terminations. |
| `subscription.activated` | Assignment and activation time |
| `subscription.replaced` | Source and target assignments and activation time |
| `subscription.change_scheduled` | Source, selected target terms and scheduled boundary |
| `subscription.end_scheduled` | Assignment and confirmed cutoff |
| `subscription.intent_cleared` | Assignment and withdrawn cutoff or selected target, including both when applicable |
| `subscription.cycle_changed` | Assignment and previous and applied cycles |
| `subscription.eligibility_changed` | Assignment and previous and accepted eligibility |
| `subscription.ended` | Assignment, ending time and safe terminal reason |
| `purchase.accepted` | Purchase ID, Plan ID, version ID, exact `bigint` quantity and acceptance time |

Identify assignments by Subscription ID, Plan ID and exact version. Include applicable cycle terms. A scheduled target ID identifies the selection, not an activation. On clearance, report a missing target Plan ID as null. Keep the version ID. Retain the accepted identities even if a handler deletes the Customer or reuses its public ID.

## customer.updated

The named handler receives `{ payload }` after a subscription lifecycle change or a newly accepted Purchase.

The payload contains `readonly customerId: string` and `readonly subscriptions: ReadonlyArray<SubscriptionSummary>`, using the public [[customer#Customer summaries|SubscriptionSummary]] type. It contains no raw provider objects or delivery identity.

The payload reflects accepted local state for the original Customer, including the triggering subscription change or a later accepted state. It uses the same current assignments, confirmed future-purchase projections, and nullable provider observations as Customer reads. Pending replacements are not confirmed future summaries.

A Purchase does not add a subscription. Use `purchase.accepted` for Purchase details.

An existing Customer with no selected subscriptions receives `subscriptions: []`. If the Customer is missing, Synza skips only the `customer.updated` notification.

The payload proves neither payment nor access. Use [[customer#Get a Customer]] for a fuller summary; that read can return missing or later state. Use [[entitlement#Check Feature access|allowance checks]] for current access decisions.

Stripe's `customer.updated` can refresh the observed payment preference. It does not update the host profile or invoke Synza's named callback. Verified Go activation can invoke the callback.

## invoice.updated

The named handler receives `{ payload }` for an accepted [[invoice#Invoice summaries|InvoiceSummary]]. Use it to refresh a billing interface or invalidate a cache.

```ts
{
  readonly customerId: string
  readonly invoice: InvoiceSummary
}
```

Use the authorized owner's public Customer ID and the exact summary from acceptance. Dispatch from those values without additional reads, provider requests or billing reconstruction.

| Observation | Attempt notification |
| --- | --- |
| First accepted finalized summary, including after a stored draft | Yes |
| Accepted change to any public field, including at an equal event timestamp | Yes |
| Identical public values, including a timestamp-only update | No |
| Draft, older, rejected, skipped or duplicate observation | No |

The trigger is the accepted change, not the Stripe event name. For example, `invoice.finalized` can trigger this handler and Stripe's `invoice.updated` can leave the summary unchanged. The callback neither reminds the Customer nor proves payment.

## Wildcard handler

The catch-all handler (`*`) receives `{ event: { name, payload } }` for all 11 commercial occurrences and both state notifications. Use `event.name` to narrow the payload.

For each dispatch, the named and catch-all handlers receive the same payload values. They need not receive the same object. [[webhook#Handler execution]] defines ordering and waiting.

## When handlers run

Evaluate [[webhook#invoice.updated]] independently. Attempt `customer.updated` after a subscription lifecycle change or Purchase acceptance, regardless of the operation's entry point.

Attempt `customer.updated` before `purchase.accepted` even when subscriptions are unchanged. Pending, failed and previously accepted Purchases do not trigger another refresh.

Notify for accepted assignments, replacements, eligibility changes, cycle changes, changes to confirmed future intent and termination. A pending selection or intermediate provider step alone does not qualify. See [[subscription]].

Customer creation with one or more [[customer#Free defaults]] triggers one setup dispatch after acceptance, outside retries and before optional provider synchronization or commercial execution.

The event reports an accepted change, not command completion. If the command accepts another change, dispatch again. A handler can read or change state between the two operations. A later refusal does not retract the setup event.

Do not dispatch `customer.updated` for:

- Unchanged setup, profile-only edits, or provider Customer synchronization.
- Usage deductions, allowance reads, or lazy renewal maintenance.
- Provider-summary refreshes, including invoices.
- No-ops or duplicate deliveries that accept no new change.

Handlers do not report every access or balance change. Access cutoffs and lazy allowance resets can take effect without a lifecycle write.

## Webhook route

Mount `billing.handler(request)` through the host's server route. It handles signed webhook ingress as well as billing commands.

[[runtime#Integration configuration and lifecycle#Application configuration]] defines the configured base path; [[cli#Commands]] owns route scaffolding. Forward the original Request so signature verification receives the exact body. The host owns ordinary Stripe endpoint registration under [[stripe#Integration scope and API version]].

## Local development and retry

Use `synza listen` for new local test deliveries and `synza replay` for one retrieved test event.

[[webhookDelivery]] defines delivery paths, authentication and replay restrictions. [[cli#Listener configuration]] defines setup and shutdown.

Replay repeats delivery, not the billing operation. An unknown provider outcome never authorizes repeating a mutation.

## Duplicates, ordering, and retries

Return success only when no required work remains. Apply [[webhookProcessing#Receipt and effect acceptance]] even when deliveries overlap.

| Delivery | Response |
| --- | --- |
| Invalid delivery or malformed required input | Reject. |
| Valid unsupported event or demonstrably unrelated work | Acknowledge without billing effects. |
| Optional display only, no known owner | Acknowledge without promising later acquisition. |
| Missing required attribution, conflicting ownership or unavailable required evidence | Report failure. Missing references alone do not prove irrelevance. |
| Required work complete, including a completed duplicate | Acknowledge. |

Classify each responsibility separately. Skipping display does not resolve payment, lifecycle or Payment Method detachment work.

Stripe can repeat deliveries or send them out of order. Its [automatic retries](https://docs.stripe.com/webhooks#automatic-retries) are finite. See [[webhookProcessing#Failure and continuation]].

## Failure results

Use configured [provider communication](https://docs.stripe.com/billing/revenue-recovery/customer-emails) for asynchronous Customer reminders. Synza does not guarantee delivery.

Report collection blockers such as failed finalization through safe operational diagnostics, not [[activity#Activity kinds|Activity]]. A payment failure is not itself a webhook processing failure. Apply [[webhookProcessing#Failure and continuation]] to unresolved work.

## Handler execution

Invoke handlers after confirmed Jazz acceptance, outside transactions and retry scopes.

At each reporting point attempt `customer.updated`, then `invoice.updated` when applicable, then each occurrence in commercial order. Report creation before its default activations. Preserve one setup refresh for any number of defaults. Preserve separate occurrences across dependent steps even when one refresh suffices.

Skip a missing Customer snapshot without discarding accepted occurrences. Isolate mutable payloads across callbacks. Failure of one handler does not suppress other attempts. Reentrant calls can interleave notifications. A lost verdict or later observation of absence alone does not authorize an occurrence dispatch.

[[webhookProcessing#Receipt and effect acceptance]] defines atomic billing and receipt completion. Handler waiting does not make delivery durable.

Do not place handlers between required provider steps. After accepted cleanup, finish or fail the dependent billing continuation before notification. A later failure does not suppress notification of accepted cleanup.

Skip `customer.updated` payload preparation if neither matching handler is configured. Preparing the payload must not change billing state or call a provider. See [[boundaries#Provider coordination#Provider facts and local reads]].

If enrichment fails, log a safe diagnostic and skip only that dispatch. Do not log raw error details or provider payloads. Do not fail accepted billing or retry billing or notification to repair enrichment.

Invoke the named handler before the catch-all handler. Await each handler with separate error handling. A named-handler rejection must not suppress the catch-all handler. Log failures without changing an accepted billing result.

Synza adds no internal handler timeout. The host bounds its handler work. A handler that never settles delays the enclosing command or webhook call and prevents catch-all dispatch while Synza waits.

Handler waiting belongs to the enclosing call. [[runtime#Runtime lifetime|Instance disposal]] does not separately end it. A pending handler can delay disposal. Caller cancellation does not undo accepted billing or authorize retrying delivery.

## Handler delivery

Synza attempts notification after accepting the change, but does not guarantee that the host receives or completes it.

A crash can lose the notification. A handler error is logged without automatic delivery retry. There is no notification replay or delivery ordering guarantee. Consumers must tolerate repeated calls; exactly-once delivery is not promised.

[[activity]] defines selected retained occurrences. Jazz observation exposes current state, not handler-delivery history.

Billing remains accepted when notification is lost, fails, or never completes. Never repeat provider work or billing acceptance to repair a handler.

## Handler examples

Workspace `org_123` pays for Go. These cases distinguish accepted activation from handler delivery.

| Situation                                                                                    | Result                                                                                                             |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Backend stops before activation acceptance                                                   | Redelivery can verify the event again.                                              |
| Backend stops after activation acceptance but before handlers                                | Go remains accepted. The app notification can be lost.                                                             |
| Stripe redelivers an already processed event                                                 | No second activation or notification attempt is created from that duplicate.                                       |
| Named handler rejects                                                                        | Billing remains accepted. Synza logs the error without retrying delivery and still attempts the catch-all handler. |
| One delivery activates a Subscription and changes an Invoice | Attempt Customer and Invoice refreshes, then activation. |
| Named handler never settles                                                                  | The enclosing call and catch-all wait. Synza adds no handler timeout. An active handler can delay disposal.        |
| Caller cancels while a handler is pending                                                    | Billing remains accepted. Host handler work can continue; remaining delivery is not guaranteed.                    |
| The host receives a repeated callback                                                        | The host must tolerate the repetition; the callback does not represent another billing acceptance.                 |
| Go activation is followed by another accepted change, but callbacks arrive in reverse order  | The host must not reconstruct lifecycle order from callbacks. Read current billing state instead.                  |

## Handler return values

Handlers return `void` or `Promise<void>` on both server execution surfaces.

Returning an Effect does not execute it. Effect hosts must execute handler work before their returned Promise resolves. Both [[billingApi#Execution surfaces|execution surfaces]] use the same [[webhook#Handler execution|completion and failure rules]].

## Supported events

Select events by the outcome they can change. An event name alone does not establish payment, applied terms, ownership, or completion.

| Events                                                                                                                                                                  | Required responsibility                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `checkout.session.completed` | Continue subscription Checkout or a correlated purchase. Verify mode, ownership, and required payment. Ignore setup mode. |
| `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`                                                                                     | Verify the current outcome of a correlated purchase and continue the same payment.                                            |
| `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`                                                                                  | Verify the current outcome of a purchase-bound payment. Accept eligible payment once; failure and cancellation grant nothing. |
| `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`      | Verify lifecycle state, including trial completion, and apply applicable local changes.                                       |
| `customer.subscription.pending_update_applied`, `customer.subscription.pending_update_expired`                                                                          | Verify applied target facts or expired Change intent.                                                                         |
| `invoice.finalized`, `invoice.updated` | Observe finalized Invoices for display. |
| `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible` | Verify applicable payment and lifecycle facts. Also observe finalized Invoices for display. |
| `invoice.payment_action_required` | Check the original payment when an affected operation needs interaction. |
| `invoice.finalization_failed` | Diagnose blocked collection even though no finalized summary exists. |
| `customer.updated` | Observe the Customer payment preference. |
| `payment_method.attached`, `payment_method.updated`, `payment_method.automatically_updated` | Observe the attached instrument. |
| `payment_method.detached` | Remove the instrument and preserve detachment. |
| `subscription_schedule.updated`, `subscription_schedule.released`, `subscription_schedule.completed`, `subscription_schedule.canceled`, `subscription_schedule.aborted` | Verify future intent, applied target facts, and interruption without accepting activation from the event name alone.          |

See [[webhook#Duplicates, ordering, and retries]] for acknowledgment.

## What Synza updates

Route each verified event to its owning contract. [[stripe#Verification by operation]] defines the provider facts each supported operation needs.

[[stripe#Subscription operations]] defines the immediate-Change sequence shared by command results and notifications.

| Work                                              | Owning contract                                     |
| ------------------------------------------------- | --------------------------------------------------- |
| Subscription and purchase outcomes                | [[subscription]], [[purchase]]                      |
| Finalized Invoice summaries | [[invoice#Synchronize invoice observations]] |
| Saved instruments and Customer preference | [[customer#Observe saved payment methods]] |
| Payment continuation | [[subscription#Subscription results]], [[purchase#Purchase results]] |

Pending-update and schedule events trigger target verification. Check [[stripe#Verification by operation#Lifecycle changes|existing eligibility]] separately. [[webhookProcessing#Concurrency and ordering]] protects current intent and successors.

## Acceptance scenarios

These cases distinguish invalid delivery, classification, ordering, and subscription effects.

| Scenario                                                          | Required observation                                                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Signature, destination, mode, or payload compatibility is invalid | Accept no billing work or business effects.                                                            |
| A valid account event omits `account` or supplies null            | Use the bound destination; accept no foreign explicit account.                                         |
| An Intent belongs to another workflow | Do not treat it as a Purchase. Check any remaining responsibilities. |
| Invoice payment arrives before subscription creation notification | Obtain required related facts without relying on delivery order; grant no unverified target access.    |

[[subscription#New subscriptions#Activation]] and [[subscription#Renewal and payment failure]] define activation and restored eligibility. [[webhookProcessing#Acceptance scenarios]] covers interrupted and concurrent processing.

[[invoice#Acceptance scenarios]] covers invoice observations and reads. [[stripe#Payment route selection]] owns route selection; [[subscription#Trial access]] owns mapped trial transitions.

## Scope limits

Synchronization does not add subscription methods, refunds, disputes, external Plan or schedule import, or general standalone PaymentIntent recording.

Purchase-bound PaymentIntent outcomes serve purchase acceptance and continuation, not general payment history.

Trial creation, configuration, and qualification remain outside scope. [[subscription#Trial access]] covers mapped `trialing` assignments.
