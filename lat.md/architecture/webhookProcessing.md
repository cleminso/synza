# Webhook processing

Synza recognizes completed events. Each billing domain protects its own effects across events, commands and reconciliation.

## Contents

[[webhook]] defines event responsibilities and acknowledgment. [[webhookDelivery]] owns hosted transport and replay.

- [Delivery verification](#delivery-verification)
- [Receipt and effect acceptance](#receipt-and-effect-acceptance)
- [Concurrency and ordering](#concurrency-and-ordering)
- [Failure and continuation](#failure-and-continuation)
- [Operator diagnostics](#operator-diagnostics)
- [Retention and removal](#retention-and-removal)
- [Processing protocol](#processing-protocol)
- [Acceptance scenarios](#acceptance-scenarios)

## Delivery verification

Authenticate every delivery, including duplicates. Verify the signature over the exact raw body with normal timestamp validation. Relay delivery also requires [[webhookDelivery#Stored delivery authentication|protected Stripe-origin evidence]].

Check the configured account, mode and supported snapshot version. An omitted or null `account` uses the bound destination. Reject foreign explicit accounts or contexts. [[stripe#Integration scope and API version]] defines the store and client pairing.

## Receipt and effect acceptance

Recognize completed events before provider requests. Skip their effects and callbacks. Completion means all required work for the event was resolved, not that a payment or billing change occurred.

Recheck completion in a [[storage#Jazz transaction acceptance|serializable transaction]]. Accept all remaining required local effects and the completion record together. Include any valid [[invoice#Synchronize invoice observations|Invoice projection]] due for update in that transaction. On rejection, accept none of those changes. Redelivery can retry the event.

Keep provider calls outside database retries. Await authority acceptance before reporting completion.

Apply [[subscription#Renewal and payment failure|verified loss of eligibility]] even when payment work remains unresolved. Report the unfinished work and leave the delivery retryable. Never separate activation from accounting.

| Owner | Subscription lifecycle responsibility |
| --- | --- |
| Stripe | Collect payment, retry and report provider status. |
| Stripe adapter | Verify ownership, current status and applicable terms. |
| Subscription | Accept assignment and eligibility changes. |
| Entitlement | Apply eligibility, cutoffs and balances to access and spending. |
| Webhook processing | Record completion or failure with accepted effects. Suppress completed duplicates. |

## Concurrency and ordering

Concurrent deliveries may repeat safe reads. Never create a Customer or guess an owner. Apply billing effects only to the [[customerLifecycle#Provider association|original owner]], applicable assignment, source and target. Preserve successors, grants and consumption.

Delivery order and event timestamps do not establish current financial state. [[stripe#Customer synchronization]] defines display ordering.

| Late Subscription evidence | Action |
| --- | --- |
| Proven obsolete | Ignore the obsolete effect. Preserve the current assignment. |
| Attribution unclear | Leave dependent work unresolved. Do not reconstruct the full assignment history solely to acknowledge delivery. |
| Independent current restriction or termination verified | Apply it even if an earlier payment remains unresolved. |

Before changing mutable billing facts such as eligibility or a cutoff, detect conflicting observations accepted since verification began. Discard stale evidence even if the newer verification only confirmed stored state. Verify again if the decision still depends on it.

## Failure and continuation

Redelivery can retry unfinished work immediately. Recheck accepted facts before continuing. An interruption or lost response proves neither rollback nor permission to repeat a mutation. See [[stripe#Remote execution and local acceptance]].

Keep unresolved failures actionable. Identify the verified event and affected resource, when known. Record when the failure occurred and a safe reason that distinguishes invalid evidence, attribution conflicts, unavailable reads and local rejection. Follow [[boundaries#Failures and diagnostics]].

Diagnostic capture can fail. Preserve the original failure. Do not require complete attempt history or block unrelated commands.

## Operator diagnostics

An operator can inspect the receipt in Jazz. Store diagnostics only with an existing outcome write. Never use them to determine ownership, verify settlement, authorize replay or decide whether to retry.

`firstObservedAt` is the local observation time of the delivery that first stored an outcome. Preserve its authenticated `payload` across retries. Neither field describes an earlier delivery that left no record. Concurrent arrivals can commit out of order.

`attemptCount` counts committed failure and completion outcomes, not deliveries. Do not count transaction retries, completed duplicates or late failures after completion. Interruption or a failed write can leave no record. Do not infer an outcome from a lost verdict.

Existing receipts retain their original payload. Start the count at zero for migrated rows. Leave unknown observation times null. Do not reconstruct history from claims.

Keep only bounded facts from the signed resource. Omit unknown or malformed values. Never copy retrieved state, raw objects, arbitrary metadata, card details, secrets, personal information, URLs or free text.

| Resource         | Diagnostic fields                                                     |
| ---------------- | --------------------------------------------------------------------- |
| PaymentIntent    | Status, amount, amount received, currency and the Synza Purchase UUID |
| Checkout Session | Mode, status, payment status, total and linked Intent ID              |
| Invoice          | Status, amount paid, amount remaining and currency                    |
| Payment Method   | Recognized instrument type and whether a Customer is linked           |
| Customer         | Default Payment Method ID or explicit clearance                       |

Keep `failedAt` and `lastFailureCode` for the latest unresolved failure. On completion, clear both, set `processedAt` and preserve the count and original observation.

## Retention and removal

Keep compact receipts by event identity without automatic expiry. Retain event type, resource identity when available, and completion time or unresolved diagnosis. [[authorization#Native data access]] governs inspection.

Preserve completed `payment_method.detached` receipts as terminal evidence even without a prior summary or known owner. Accept removal and its evidence together. Check that evidence when accepting any later observation of the instrument.

Financial attribution belongs to the owning operation. Relay expiry cannot remove financial or terminal evidence. [[webhookDelivery#Stored delivery authentication]] owns replayable content.

## Processing protocol

The adapter verifies and classifies input. [[stripe#Verification by operation]] determines which facts are needed. Local observations can resolve ownership, apply effects and complete together.

### Event normalization

Decode required fields for the applicable operation. Pass provider-neutral facts to Core. Keep Stripe objects, receipt handling and display observations in the adapter.

### Receipt transitions

Only accepted completion suppresses processing. A diagnosis describes unresolved work.

| Outcome                                                              | Receipt decision                                                            |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| All required work is resolved, including a finding that none applies | Clear unresolved failure fields. Preserve completion against late failures. |
| Confirmed failure with work outstanding                              | Retain the latest safe diagnosis only if the event remains unresolved.      |
| Acceptance unknown                                                   | Report uncertainty. Do not infer failure or overwrite an accepted outcome.  |
| Late failure after resolution                                        | Preserve completion. Do not restore the diagnosis.                          |

## Acceptance scenarios

These cases distinguish completion from execution and financial acceptance.

| Scenario                                                                          | Required result                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Two deliveries overlap                                                            | Neither can report success merely because the other started.                                   |
| Distinct events and a command confirm one activation                              | Apply [[subscription#New subscriptions#Activation]] once. Preserve subsequent consumption.     |
| Completion transaction is rejected                                                | Accept none of its effects. Redelivery can retry.                                              |
| Invoice projection write is rejected in an event that also accepts billing effects | Accept none of that event's effects. Redelivery can retry.                                     |
| Response is lost after acceptance                                                 | Redelivery recognizes completion without provider work.                                        |
| A reads `active`. B confirms `past_due` on an ineligible assignment before A commits. | A cannot restore from its stale read. B preserves eligibility. |
| Eligibility changes to ineligible but target payment remains unresolved | Stop access. Redelivery can resolve payment without repeating accepted effects. |
