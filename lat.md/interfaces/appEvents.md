# App events

Optional host callbacks report accepted subscription lifecycle changes. They are best-effort hints to read current billing state, not a durable change feed.

## Table of contents

Read the purpose and trigger scope before using callbacks for host reactions.

- [Purpose and ownership](#purpose-and-ownership)
- [Registration and payload](#registration-and-payload)
- [Trigger scope](#trigger-scope)
- [Dispatch and failures](#dispatch-and-failures)
- [Best-effort delivery](#best-effort-delivery)
- [Worked example](#worked-example)
- [Callback return values](#callback-return-values)

## Purpose and ownership

Synza owns billing decisions and provider synchronization. The host can observe accepted lifecycle changes without handling raw provider events.

Use callbacks for optional logging, refresh hints, or host projections that can recover through normal reads. Do not rely on callbacks alone for access enforcement, required provisioning, accounting, or required messages.

Three contracts remain separate:

- [[stripeExecution#Processing and recovery decisions|Durable webhook receipt]] retains incoming provider work and supports startup recovery.
- [[storage#Jazz transaction acceptance|Jazz acceptance]] confirms local billing changes.
- App callbacks attempt host notification after acceptance. Durable incoming work does not make these outgoing calls durable.

No event entity, event table, outbound queue, or separate event service is selected. Jazz observation is a current-state interface, not a substitute for durable app-event delivery.

## Registration and payload

The host supplies an optional `on` map in existing server configuration. `customer.updated` selects one app event; `*` selects every defined app event.

The event payload contains `readonly customerId: string` and `readonly subscriptions: ReadonlyArray<SubscriptionSummary>`. Reuse the public [[billingReads#Customer summaries|SubscriptionSummary]] type. Do not supply raw provider objects or a delivery identity.

The named handler receives `{ payload }`. The catch-all handler (`*`) receives `{ event: { name, payload } }`. Both receive the same payload object, built once for that dispatch.

Read accepted local state after lifecycle acceptance. Use the same current assignments, confirmed future-purchase projections, and nullable provider observations as Customer reads. Pending replacements are not confirmed future summaries. This is not a historical snapshot; a later accepted change can appear.

An existing Customer with no selected subscriptions receives `subscriptions: []`. A Customer with removal in progress remains eligible under the same subscription read rules. Skip both handlers if the Customer is missing.

Callbacks can run during startup recovery before creation returns. Use the payload and host resources available before creation. Do not depend on the returned `billing` variable.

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
  "*": async ({ event }) => {
    console.log(
      event.name,
      event.payload.customerId,
      event.payload.subscriptions,
    );
  },
};
```

The payload is a subscription observation, not proof of payment or access. After creation, consumers can use [[billingApi#Server-only Customer methods|Customer reads]] for a fuller summary. That read can return missing or later state. Use [[billingApi#Allowance checks and reporting|allowance checks]] for current access decisions.

Stripe and Synza use `customer.updated` for different facts. Synza does not forward provider events by matching names.

- Stripe's event reports a changed provider Customer. Valid default-only events follow [[stripeNotifications#Notifications and reconciliation|signed ingress validation]] and are ignored without receipt work or an app event.
- Synza's app event reports an accepted subscription lifecycle change. Verified Pro activation can emit it; replacing one Free Plan with another can emit it without a Stripe webhook.

The request-identification callback remains separate. It resolves and authorizes incoming requests under [[billingApi#Customer resolution|Customer resolution]], not outgoing notifications.

## Trigger scope

Attempt `customer.updated` after a newly accepted subscription lifecycle change and its related Entitlement changes, regardless of the operation's entry point.

Included changes are Free-default assignment during setup and accepted future-intent changes, activation, replacement, or cancellation. Scheduling emits only after confirmed intent acceptance, without creating a target assignment. [[customers|Customers]] and [[subscriptions|Subscriptions]] own validity; unresolved admission emits nothing.

Setup attempts one dispatch when it accepts one or more new defaults. Dispatch runs after confirmed acceptance, outside retries, and before optional provider Customer synchronization. Unchanged setup and profile-only edits do not dispatch.

Do not emit for:

- Profile-only edits or provider Customer synchronization.
- Usage deductions, allowance reads, or lazy renewal maintenance.
- Invoice, payment-method, or other provider-summary refreshes.
- No-ops, replayed outcomes, or duplicate deliveries that accept no new lifecycle change.

Dispatch follows the accepted business decision, not arbitrary table writes. Access can end without a lifecycle write, and allowances can change during lazy evaluation. This event therefore does not report every access or balance change.

## Dispatch and failures

Invoke callbacks after confirmed Jazz acceptance, outside transactions and retry scopes. For webhook processing, confirm billing effects and processed status together before dispatch.

Do not place callbacks between required provider steps. After accepted cleanup, finish or fail the dependent billing continuation before notification. A later failure does not suppress notification of accepted cleanup.

If neither handler is configured, do not read callback summaries. Otherwise, build the payload through an independent read-only enrichment step. Do not run allowance maintenance, synchronize providers, or make provider calls.

If enrichment fails, log a safe diagnostic and skip both handlers. Do not log raw error details or provider payloads. Do not fail accepted billing, reopen processed webhook work, or retry billing or notification to repair enrichment.

Invoke the named handler before the catch-all handler. Await each handler with separate error handling. A named-handler rejection must not suppress the catch-all handler. Log failures without changing an accepted billing result or reopening processed webhook work.

Synza adds no internal handler timeout. The host bounds its callback work. A handler that never settles delays the enclosing command or processor and prevents catch-all dispatch while Synza is waiting. Rejection allows dispatch to continue under the separate error handling above.

Callback waiting belongs to the enclosing caller or processor step. [[setup#Integration configuration and lifecycle#Synza lifecycle|Instance disposal]] does not separately end it. A pending handler can delay processor disposal. Caller cancellation does not undo accepted billing or authorize retrying delivery.

Promise and Effect surfaces use these same completion and failure rules. Host callback noncompletion does not undo accepted billing or reopen processed webhook work.

## Best-effort delivery

Synza attempts notification after accepting the billing change, but does not guarantee that the host receives or completes it.

A crash can lose the callback. A handler error is logged without automatic delivery retry. There is no notification replay or delivery ordering guarantee. Consumers must tolerate repeated calls; exactly-once delivery is not promised.

Billing remains accepted even when notification is lost or fails. Never repeat provider work or billing acceptance to repair a callback. Use callbacks for optional reactions, not work that must happen. The examples below show these limits.

## Worked example

A Customer pays for Pro. The incoming webhook and the outgoing app notification have different recovery guarantees.

1. Synza verifies the webhook and durably accepts recoverable pending work before returning `2xx`.
2. The internal processor verifies Pro terms and the accepted provider payment outcome for the intended invoice. Checkout completion alone grants no access.
3. Jazz accepts Pro activation, related Entitlement changes, and processing completion atomically.
4. Synza reads the Customer's current and scheduled subscription summaries from accepted local state.
5. Synza attempts the named callback, then the catch-all handler. Both receive the same payload with the Customer ID and `subscriptions`.

The same callback contract applies when a server command replaces one Free Plan with another. A provider webhook is not required to produce an app event.

| Situation | Result |
| --- | --- |
| Backend stops after durable receipt but before processing | Startup discovers pending work. Pro remains subject to the existing acceptance rules. |
| Backend stops after activation acceptance but before callbacks | Pro remains accepted. The app notification can be lost; startup recovery does not promise callback delivery. |
| Stripe redelivers an already processed event | No second activation or notification attempt is created from that duplicate. |
| Named handler rejects | Billing remains accepted. Synza logs the error without retrying delivery and still attempts the catch-all handler. |
| Named handler never settles | The enclosing call or processor step and catch-all wait. Synza adds no handler timeout. An active processor callback can delay disposal. |
| Caller cancels while a handler is pending | Billing remains accepted. Host callback work can continue; remaining delivery is not guaranteed. |
| The host receives a repeated callback | The host must tolerate the repetition; the callback does not represent another billing acceptance. |
| Pro activation is followed by another accepted change, but callbacks arrive in reverse order | The host must not reconstruct lifecycle order from callbacks. Read current billing state instead. |

These are agreed target outcomes and explanatory examples, not evidence of implemented or tested behavior.

## Callback return values

Callbacks return `void` or `Promise<void>` on both server execution surfaces.

Returning an Effect does not execute it. Effect hosts must execute callback work before their returned Promise resolves. Preserve the agreed [[appEvents#Dispatch and failures|completion and failure rules]] on both [[billingApi#Execution surfaces|execution surfaces]].
