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
| `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` | Verify applied terms, status, cancellation, termination, and item periods without reading payment defaults. |
| `customer.subscription.pending_update_applied`, `customer.subscription.pending_update_expired` | Reconcile applied or expired upgrade work without assuming payment and applied terms completed together. |
| `invoice.created`, `invoice.updated`, `invoice.finalized`, `invoice.deleted` | Refresh basic invoice history, including draft deletion. Preserve deletion evidence against stale deliveries. |
| `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible` | Verify payment outcome or failure facts and refresh basic invoice state. |
| `payment_method.attached`, `payment_method.updated`, `payment_method.automatically_updated`, `payment_method.detached` | Maintain saved-method associations and summaries without changing assignments. |
| `subscription_schedule.created`, `subscription_schedule.updated`, `subscription_schedule.released`, `subscription_schedule.completed`, `subscription_schedule.canceled`, `subscription_schedule.aborted` | Reconcile schedule identity, future phases, release, completion, cancellation, and interruption. These events do not themselves accept target activation. |

Invoice lifecycle events refresh basic summaries. [[stripe#Subscription operations|Unpaid upgrade closure]] can read payment allocations separately.

Observation does not require a paid outcome or assignment attribution. Accept applicable business effects and receipt completion together. A verified payment can accept access without refreshing invoice display. Preserve newer display observations; display conversion failure does not invalidate settlement. No eventual display refresh is guaranteed.

Before skipping an invoice display write, verify its local ownership and terminal-deletion guards. Keep strict revision checks for observation-only work. Blocked business reconciliation can still delay that work.

A `subscription_update` invoice without an applicable retained Synza upgrade has observation work only. Copied metadata cannot replace an upgrade's bound invoice. If an unresolved upgrade still lacks its original invoice and correlation is insufficient, retain the unknown outcome.

Pending-update events trigger independent verification of the original operation. They do not prove payment or applied target terms. Unsupported external Price edits are not imported.

An invoice notification without a known local Customer association remains blocked. Do not create a Customer from the notification.

During Customer removal, known bound nonterminal notifications follow [[stripeExecution#Customer removal coordination|checked receipt-only completion]]. That contract owns the ownership checks and forbidden effects.

`invoice.deleted` and `payment_method.detached` retain their separate terminal receipt facts below. They do not use the nonterminal removal no-op path.

Local summaries remain the last accepted basic invoice observation, not guaranteed-current Stripe state or a payment-transition history.

The event list serves the selected automatic-card subscription scope. [Partial subscription payments](https://docs.stripe.com/invoicing/partial-payments) under `send_invoice` do not establish support for initiating partial payments under automatic collection.

Do not subscribe to all events. Async Checkout payment events, `subscription_schedule.expiring`, trial reminders, refunds, and disputes have no selected processing responsibility. Adding methods or responsibilities requires revising the scope and event list together.

Payment-default observation is removed. Valid default-only events, including `customer.updated`, are acknowledged and ignored after normal signed ingress validation. They create no receipt or queue work. Lifecycle events keep their independent business work without a default read.

Upgrade and schedule notifications identify the original operation and trigger independent outcome verification. They do not require historical terms to match the captured request. Retain resource and request correlation before acknowledgment under [[stripeExecution#Processing and recovery decisions|durable recovery]].

Verify the original invoice, payment outcome, applied terms, and service period separately where payment is required. Schedule verification uses current provider terms and captured intent. Apply the exact [[stripe#Subscription operations|pre-boundary closure rules]], not a blanket any-invoice veto. A delayed event must not overwrite newer accepted intent. Exact metadata correlation can still identify the original invoice without an event request key.

Use [[stripeSchema#Stripe tables#Subscription linkage|native source identity and progress]] and [[stripeExecution#Subscription change coordination|coordination rules]] for immutable request admission and prerequisite retirement. Recheck source, intent, observations, and receipt ownership; no subscription sender-stop checkpoint is required.

Before the boundary, schedule and lifecycle evidence can confirm future intent but cannot accept target activation. At or after the boundary, verify current payment and applied terms or Free-target cancellation. An unresolved boundary-crossing replacement quarantines affected activation, not unrelated add-ons.

Renewal notifications identify the original invoice and operation. [[stripe#Payment coverage evidence|Renewal verification]] uses those identities.

For a retained scheduled target, a paid-invoice notification verifies prospective activation using that exact invoice. It does not substitute the Subscription's latest invoice. A prior blocked lifecycle notification does not require another lifecycle delivery.

Subscription-creation and paid-invoice notifications can continue an admitted direct purchase under [[stripe#Subscription operations|activation verification]] and [[stripeExecution#Completion and recovery|creation proof]]. Notifications never create a Subscription or select a card.

Validate the signed destination, resource identities, and required correlation before admission. Embedded invoice lines and periods are not admission requirements or settlement evidence. Processing retrieves the original invoice and its complete lines. Event-ID-only storage is insufficient durable input.

Resolve a detached PaymentMethod's existing local associations by scoped PaymentMethod ID; do not require the former Customer in that snapshot. Retain verified detachment even if attachment has not been processed. Delayed attachment or update deliveries must not restore the association. [[stripeSchema#Stripe tables#Saved payment method|Saved-method representation]] owns the terminal detachment field.

Retain terminal detachment through native method identity, event type, and destination on the shared receipt. Every saved-method acceptance checks this evidence, including pending and blocked receipts. Detachment without an owner creates no Customer or saved-method row. Customer removal does not remove this shared evidence.

Capture saved-method revision and ownership before provider reads. Recheck them and advance the revision at observation acceptance. Subscription observations use the [[stripeSchema#Stripe tables#Subscription linkage|unique creating owner and atomic capture]]. Changed preparation requires fresh provider reads outside database retries. Receipt claims and event timestamps do not establish cross-event freshness.

Retain signed draft-deletion identity before acknowledgment, without the draft summary. Deletion becomes terminal when receipt completion is accepted. Pending or blocked receipts do not establish terminal deletion. Preserve live Customer, ownership, revision, and known non-draft conflict checks.

Complete deletion and any existing draft's soft deletion atomically. If no invoice row exists, create none. Every invoice writer checks scoped completed-deletion receipts during acceptance. Keep revision fencing for competing observations; stale work must not restore a deleted invoice.

Checkout expiration, abandonment, and timeouts alone do not prove closure without activation under [[provider#Verification and uncertain outcomes|verification rules]]. Read-only consumers use relevant native action facts, not complete retry bodies. Source termination can be accepted independently while target closure remains blocked.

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
- **Completed duplicate:** verify signed ingress, then recognize scoped event completion without decoding or comparing cleared work.
- **Deletion before observation:** accept draft deletion without creating an invoice summary. Later observations and prepared writes cannot restore it. Pending or blocked deletion alone does not establish this terminal state.
- **Stale upgrade or schedule terms:** reconcile the correctly identified original operation when independent provider verification establishes its permitted outcome. Unpaid or unapplied upgrades do not activate targets. Wrong resources and unsafe closure remain blocked.
- **Unmarked replacement timing:** preserve capture and original evidence. A null marker does not authorize reinterpretation as a new immediate upgrade. Missing evidence leaves work blocked for reconciliation.
- **Renewal snapshots:** accept valid original-invoice identity and correlation even when embedded lines are absent, incomplete, or unsuitable for verification. Processing retrieves complete provider lines and selects exactly one non-proration candidate by retained Subscription, item, and Price before checking its terms and period.
- **Delayed renewal:** obtain both coverage bounds from the original currently paid invoice's complete paginated lines. Newer Subscription periods and `latest_invoice` cannot replace them.

## Development delivery retry

The development CLI replays one original test or sandbox event through signed local HTTP ingress. It does not recover blocked processing or provide production recovery.

- Enforce development mode and test/sandbox scope; reject live-mode deliveries.
- Preserve the original event identity and normal authentication, verification, correlation, and deduplication rules.
- Do not provide an unchecked unsigned dispatch path or force repeated accepted business effects.

Use `synza replay --event evt_original --url http://127.0.0.1:3000/synza/webhook --yes`. Require `NODE_ENV=development` or `test`, `STRIPE_API_KEY`, and `STRIPE_WEBHOOK_SECRET`. Credentials stay in the environment, not command arguments or diagnostics.

Retrieve the original event through the authenticated test destination. Check account, mode, event identity, and the pinned API version. If `account` is absent, add the authenticated account to a copied delivery envelope. Preserve the original event ID, business snapshot, and request identity; do not change the retrieved object.

Sign one serialization of that account-bound envelope with the configured secret and send it through normal ingress. This is a locally signed snapshot delivery, not an unchanged provider envelope. Accept only literal HTTP loopback destinations; reject redirects, URL credentials, queries, and fragments.

HTTP success confirms local ingress acknowledgement, not completed billing effects. Ignored events create no receipt. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns receipt acceptance. Replay does not reset blocked status or attempt history. [[stripeExecution#Operator reconciliation|Trusted receipt maintenance]] remains separate.
