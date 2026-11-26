# Stripe notifications

This contract defines selected Stripe notifications, observation refresh, and development delivery retry. It does not establish implemented support or verified recovery.

## Table of contents

Read delivery rules and examples before retrying development events.

- [Notifications and reconciliation](#notifications-and-reconciliation)
  - [Agreed rule](#agreed-rule)
  - [Stripe behavior](#stripe-behavior)
  - [Acceptance examples](#acceptance-examples)
- [Development delivery retry](#development-delivery-retry)

The [[stripe#Integration scope and API version|Stripe integration scope]] governs the selected events. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns durable receipt, processing claims, and runtime recovery.

## Notifications and reconciliation

Verified deliveries and explicit reconciliation obtain facts without rewriting accepted business history.

### Agreed rule

Use [[provider#Verification and uncertain outcomes|provider verification]] and the accepted-activation rules in [[subscriptions#Scheduled activation|Subscriptions]]. [[authorization#Host boundary|Authorization]] owns trusted action boundaries.

Verify signatures before acting and use event IDs for duplicate-delivery detection under [[stripeExecution#Processing and recovery decisions|durable processing]].

The snapshot registration subscribes to exactly these events for the selected operations:

| Snapshot events | Purpose |
| --- | --- |
| `checkout.session.completed` | Correlate Checkout with the captured operation and start verification. Completion alone does not prove settlement. |
| `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` | Verify applied terms, status, cancellation, termination, item periods, and Subscription payment defaults. |
| `customer.subscription.pending_update_applied`, `customer.subscription.pending_update_expired` | Reconcile applied or expired upgrade work without assuming payment and applied terms completed together. |
| `invoice.created`, `invoice.updated`, `invoice.finalized`, `invoice.deleted` | Refresh invoice history and allocations, including draft deletion. Preserve deletion evidence against stale deliveries. |
| `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible` | Verify settlement or failure facts and refresh invoice state and allocations. |
| `invoice_payment.paid` | Refresh the owning invoice and its allocations. One paid allocation does not establish full settlement. |
| `payment_method.attached`, `payment_method.updated`, `payment_method.automatically_updated`, `payment_method.detached` | Maintain saved-method associations and summaries without changing assignments. |
| `customer.updated` | Refresh Customer invoice payment defaults, not authoritative core profile values or outbound synchronization checkpoints. |
| `subscription_schedule.created`, `subscription_schedule.updated`, `subscription_schedule.released`, `subscription_schedule.completed`, `subscription_schedule.canceled`, `subscription_schedule.aborted` | Reconcile schedule identity, future phases, release, completion, cancellation, and interruption. These events do not themselves accept target activation. |

Invoice events and `invoice_payment.paid` use the same invoice refresh workflow. Fetch every allocation page when refreshing an existing invoice, and accept the invoice and its payment summaries together. The [InvoicePayment reference](https://docs.stripe.com/api/invoice-payment/object) defines allocation status and invoice-specific paid amounts.

Observation does not require qualifying settlement or assignment attribution. Preserve accepted line attribution. When an event also requires renewal or upgrade reconciliation, accept its observation, applicable business effects, and completion together. Blocked reconciliation can delay the observation.

A `subscription_update` invoice without an applicable retained Synza upgrade has observation work only. Copied metadata cannot replace an upgrade's bound invoice. If an unresolved upgrade still lacks its original invoice and correlation is insufficient, retain the unknown outcome.

An invoice notification without a known local Customer association remains blocked. Do not create a Customer from the notification.

During Customer removal, correlate late completions with retained cleanup work rather than activating purchases. [[stripe#Customer lifecycle#Customer removal|Removal cleanup]] owns the required Stripe actions; notification receipt alone does not complete them.

External allocation creation or cancellation alone has no guaranteed event-driven refresh. Do not assume `invoice.updated` covers every allocation change. Later selected notifications or reconciliation can refresh those facts. Local summaries remain the last accepted observation, not guaranteed-current Stripe state or an allocation-transition history.

The event list serves the selected automatic-card subscription scope. [Partial subscription payments](https://docs.stripe.com/invoicing/partial-payments) under `send_invoice` do not establish support for initiating partial payments under automatic collection.

Do not subscribe to all events. Async Checkout payment events, `subscription_schedule.expiring`, trial reminders, refunds, and disputes have no selected processing responsibility. Adding methods or responsibilities requires revising the scope and event list together.

Retrieve related resources for current-state verification, not as substitutes for omitted historical facts. Retain the required snapshot facts before acknowledgment under [[stripeExecution#Processing and recovery decisions|durable recovery]]. Provider-free ingress cannot preserve history absent from the notification. Event-ID-only storage is insufficient durable input.

Resolve a detached PaymentMethod's existing local associations by scoped PaymentMethod ID; do not require the former Customer in that snapshot. Retain verified detachment even if attachment has not been processed. Delayed attachment or update deliveries must not restore the association. [[stripeSchema#Stripe tables#Saved payment method|Saved-method representation]] owns the terminal detachment field.

Retain terminal detachment in the signed recovery envelope. Index its PaymentMethod ID on the shared receipt. Every saved-method acceptance checks this evidence, including pending and blocked receipts. An ownerless detachment creates no Customer or saved-method row. Customer removal does not remove this shared evidence.

Refresh Customer invoice defaults separately from Subscription defaults. For a verified Subscription, update every correctly Customer-bound operation whose target `subscriptionId` matches. A `sourceSubscriptionId` match alone does not select a target projection. Preserve captured intent, terminal outcomes, assignments, and outbound profile checkpoints.

Capture the saved-method or default owner's local revision before provider reads. Acceptance checks the revision, ownership, and complete target-operation membership. Advance revisions with accepted observations. Changed preparation requires fresh provider reads outside database-only retries. Receipt claim ownership and event timestamps do not establish cross-event freshness.

Retain a terminal marker for a signed deleted draft. Preserve its required summary facts before acknowledgment; stale deliveries must not restore it. Capture an invoice-local revision before provider financial reads. All projection writers must check and advance it. A stale preparation requires fresh provider reads outside database-only retries.

Checkout expiration, abandonment, and timeouts do not prove terminal unpaid closure under [[provider#Verification and uncertain outcomes|verification rules]].

### Stripe behavior

[Stripe events](https://docs.stripe.com/events/how-events-work) can arrive out of order and can share creation timestamps.

[Event retrieval](https://docs.stripe.com/api/events/retrieve) is limited to the last 30 days. Retrieved event data uses its creation API version; retrieving a current resource does not recover its historical snapshot.

[Undelivered-event recovery](https://docs.stripe.com/events/manage-webhook-endpoints#process-undelivered-events) can overlap automatic retries. Manual processing does not itself stop those retries.

A detached PaymentMethod can have `customer: null`. [Detachment is irreversible](https://docs.stripe.com/api/payment_methods/detach).

### Acceptance examples

Use duplicate and reordered deliveries to test the processing boundary.

- Deliver the same signed event concurrently. Accept its local effects once.
- Deliver `invoice.paid` before subscription creation notification. Obtain the required related facts without assuming delivery order.
- Run reconciliation while Stripe retries the same event. Both paths must use the selected delivery-processing identity.
- **Crash after durable receipt:** stop the backend before processor wake-up. After restart, discover unfinished work without requiring Stripe redelivery. Receipt alone must not count as completed billing effects.
- **Retry budget exhausted:** stop automatic attempts. Preserve blocked work, its identity, reason, and recovery evidence. Exhaustion must not establish remote failure or permit blind repetition of Stripe mutations.

## Development delivery retry

The development CLI retries test or sandbox deliveries through normal event processing. It is not a production recovery dependency.

- Enforce development mode and test/sandbox scope; reject live-mode deliveries.
- Preserve the original event identity and normal authentication, verification, correlation, and deduplication rules.
- Do not provide an unchecked unsigned dispatch path or force repeated accepted business effects.

Command syntax and replay-verification mechanics remain implementation work. [[stripeExecution#Processing and recovery decisions|Synza owns production recovery]] through its internal processing paths.
