# Webhook processing

How does Synza handle duplicate and concurrent webhook processing?

## Contents

[[webhook]] defines supported events and host handlers. This contract defines delivery verification and duplicate-safe processing.

- [Delivery verification](#delivery-verification)
- [Receipt and effect acceptance](#receipt-and-effect-acceptance)
- [Concurrency and ordering](#concurrency-and-ordering)
- [Failure and continuation](#failure-and-continuation)
- [Retention and removal](#retention-and-removal)
- [Processing protocol](#processing-protocol)
- [Acceptance scenarios](#acceptance-scenarios)

## Delivery verification

Verify each webhook delivery before accepting processing work.

- Verify the signature over the exact raw body with normal timestamp validation. Permit no unsigned bypass. Relay delivery also requires [[webhookDelivery#Stored delivery authentication|protected Stripe-origin evidence]].
- Check the configured account, mode, and supported payload version. An omitted or null `account` uses the bound destination. Reject foreign explicit accounts or contexts.
- Acknowledge valid, deliberately unsupported events without business effects. Report malformed supported events as failures. A default change does not remove a supported event's lifecycle or financial responsibility.
- Verify resource identities, ownership, and applicable terms under [[stripe#Verification by operation]]. Event identity alone establishes no billing result.

An invoice without a known Customer association remains unresolved. Create no Customer and guess no owner. Missing ownership does not make the work irrelevant or remove terminal detachment and draft-deletion protections.

[[stripe#Integration scope and API version]] defines the host's store/client pairing. [[webhookProcessing#Processing protocol#Event normalization]] defines incoming fact decoding.

## Receipt and effect acceptance

The handler awaits required processing before returning success. Receipt alone does not establish a billing outcome.

Authenticate under [[webhookProcessing#Delivery verification]], then obtain required provider facts. Provider calls stay outside database-only retries.

Claim the event before provider reads. This makes pending work visible and suppresses duplicate work during an active claim. Recheck ownership in the serializable transaction that accepts effects. A claim does not authorize a provider mutation.

Accept required assignment, End, allowance, financial, and activity changes with receipt completion atomically. Invoice display remains [[invoice#Synchronize invoice observations|best effort]]; required payment verification and terminal financial protections remain mandatory. Await [[storage#Jazz transaction acceptance|authority acceptance]] before reporting success.

Assignment identity independently prevents repeated activation or accounting across distinct event IDs. Receipt deduplication alone cannot protect those effects.

[[webhookDelivery#Stored delivery authentication]] owns relay retention and authentication.

Optional [[webhook#Handler delivery|host handlers]] do not determine billing success.

## Concurrency and ordering

Repeated, concurrent, and reordered deliveries must not duplicate accepted business effects or overwrite successor state.

Recheck native Customer identity, provider ownership, current assignment, and applicable source and target during local acceptance. Read current state rather than treating delivery order or event timestamps as resource freshness.

Skip effects and host notifications for a `processed` event. Retry failed work immediately. Report contention for an active claim. Redelivery can take over an expired claim.

Before accepting a lifecycle observation from a command or notification, check for conflicting facts accepted since the provider read began. Discard the observation if a conflict exists, even if the newer verification only confirmed the stored state.

Read the provider facts again before applying the change. A database retry alone cannot refresh them. Confirmation without a state change creates no eligibility change activity.

[[paymentMethod#Synchronize saved payment methods]] and [[invoice#Synchronize invoice observations]] own terminal detachment and invoice-deletion protection. [[customer#Delete a Customer]] prevents late work from restoring removed Customer activity or affecting a replacement native Customer.

## Failure and continuation

Processing failures remain visible to the delivery caller. Ordinary redelivery can retry processing.

Do not swallow required processing failures and return success. Preserve invalid input, unavailable reads, confirmed local rejection, and uncertain local or remote outcomes as distinct failures.

Safe reads can be repeated. Database conflict retries repeat local decisions, not provider mutations. A timeout or interruption proves neither rollback nor that resubmission is safe.

Only confirmed failure without business acceptance permits a failed receipt. The conditional update must preserve processed receipts; [[webhookProcessing#Processing protocol#Receipt transitions]] defines its fields.

Accept required `webhook.processing_failed` activity with that conditional failure update under [[activity#Activity kinds]]. The receipt retains its latest status, not full failure history. Later success does not rewrite retained failure activity.

A crash or unavailable storage can prevent diagnostic capture. No complete failure history is promised.

Unknown database acceptance remains unknown. Do not mark it failed or infer rollback. Redelivery reads the accepted receipt and business state before deciding whether processing is eligible.

An uncertain provider mutation can require operator diagnosis or correction at the provider.

Redelivery verifies current facts and preserves accepted business effects. It does not force activation, repeat grants, or undo consumption. Unresolved work does not impose an indefinite general block on unrelated commands.

## Retention and removal

Keep business identities and terminal protections required for duplicate-safe accounting and financial mirrors. This does not require permanent retention of every event.

Billing receipts retain event and resource identity, outcomes, and a normalized `payload` for diagnosis. The payload records provider input, not accepted billing outcomes.

Redelivery supplies authenticated input again; receipt payloads are not a replay source. No receipt inspection API is selected. [[authorization#Native data access]] owns access.

Retain processed `invoice.deleted` receipts as [[invoice#Synchronize invoice observations|draft deletion evidence]]. Ignore incomplete receipts.

[[webhookDelivery#Hosted delivery]] separately owns relay retention and delivery limits. Relay expiry does not erase accepted billing state or financial protections.

[[webhookProcessing#Delivery verification]] defines unresolved Customer associations; [[invoice#Synchronize invoice observations]] and [[paymentMethod#Synchronize saved payment methods]] define financial terminal protections.

## Processing protocol

Normalization prepares operation-specific facts. Receipt completion and required effects share one decision.

```text
Verify delivery of a supported event
├── Already processed → skip business effects
├── Active claim → report retryable contention
└── Claim new, failed or expired work
    ├── Obtain required facts outside database retries
    ├── Recheck claim ownership and billing state in the transaction
    ├── Accept required effects and receipt completion atomically
    └── Return success after authority acceptance
```

On failure, follow [[webhookProcessing#Failure and continuation]]. Unknown acceptance does not permit a failed receipt. See [[webhookProcessing#Processing protocol#Receipt transitions]] for outcome rules.

### Event normalization

The Stripe adapter decodes the authenticated incoming event and normalizes the facts each operation needs.

- Dispatch by Stripe event type. Validate required handler fields with Effect Schema.
- Select normalized fields for the receipt `payload` by event type. Omit raw Stripe objects and unnecessary Customer data.
- Map verified inputs to operation-specific, provider-neutral facts with pure TypeScript functions.
- Use Effect for provider reads, typed failures, and local acceptance. Invoice display and saved-method processing stay in the adapter.

[[boundaries#Application composition]] owns core isolation. Core selects required [[activity#Activity kinds|activity]] with accepted business changes, not from a raw event-name map. [[webhookDelivery#Stored delivery authentication]] owns original request bytes and relay evidence.

### Receipt transitions

One receipt identifies one verified Stripe event. These transitions require accepted authority writes.

- Start: record `processing` and the claim start. Clear any previous failure code. A duplicate cannot take over until five minutes have elapsed. Expiry permits takeover; only replacement revokes ownership.
- Count accepted processing attempts, not Stripe deliveries. Start `attemptCount` at one. Increment it only when a retry or takeover acquires the claim. Blocked and completed duplicates leave it unchanged.
- The receipt ID and attempt number identify the owner. Before accepting success or failure, verify that the same receipt is still `processing` at that attempt number. Never reset the counter on an existing receipt.
- Completion: only the current owner can record `processed` and the completion timestamp with the accepted effects.
- Confirmed failure: only the current owner can record `failed`, a safe failure code and the required activity together. Redelivery can retry immediately.
- Keep the claim start and attempt count on either outcome for diagnosis.
- Never replace a completed outcome. An absent receipt or a prior incomplete attempt does not prove failure.

## Acceptance scenarios

These scenarios cover awaited processing, duplicate delivery, and uncertain outcomes.

| Scenario                                                              | Required observation                                                                               |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| A required provider read or local acceptance fails                    | Report failure to the caller; do not acknowledge required work as completed.                       |
| Concurrent deliveries or distinct events describe the same activation | Accept assignment and grants once; preserve consumption and successor state.                       |
| A duplicate arrives during an active claim | Report contention without reading Stripe or changing the receipt. |
| The process stops before acceptance | Redelivery can replace the expired claim. Late success or failure from the prior owner cannot change the outcome. |
| Business acceptance succeeds before the response is lost              | Receipt completion is accepted with the effects. Redelivery skips work and does not repeat grants. |
| Acceptance waiting returns an unknown result                          | Report uncertainty; do not mark failure or overwrite later accepted completion.                    |
| Required work fails with confirmed nonacceptance                      | Apply the conditional failure transition and permit ordinary redelivery.                           |
| Inject a storage failure at receipt completion and confirm transaction rejection | Accept no activation, grants, or activation activity. Redelivery can complete the same selection once. |
| A provider mutation has an unknown outcome                            | Report uncertainty; inspect provider state before repeating the mutation.                          |
| An observation targets a removed Customer or stale source             | Create no Customer and overwrite no replacement or successor.                                      |
| A reads `active`. B accepts `past_due` for the same assignment before A commits. | A cannot restore access from its earlier read. Verify eligibility again. |
| The assignment is `past_due`. A reads `active`. B verifies and confirms `past_due` before A commits. | Keep access blocked. A must read Stripe again. B records no eligibility change. |
| A accepts `active` before B reads and accepts `past_due`. | Stop paid access. Keep the assignment and consumption. |
| An optional callback fails after acceptance                           | Preserve accepted billing; follow best-effort callback rules.                                      |
