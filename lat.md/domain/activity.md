# Billing activity

Reviewed scope: operator-first inspection, basic activity metrics, and 14 durable activity kinds. Metric definitions, read APIs, and dashboard deployment remain separate decisions.

## Contents

Use these rules to separate current state, retained activity, and billing authority.

- [Scope](#scope)
- [Actions](#actions)
- [Activity inspection](#activity-inspection)
- [Activity records](#activity-records)
- [Activity kinds](#activity-kinds)
- [Acceptance and failures](#acceptance-and-failures)
- [Activity metrics](#activity-metrics)
- [Retention and deletion](#retention-and-deletion)
- [Acceptance scenarios](#acceptance-scenarios)
- [Contract owners](#contract-owners)

## Scope

Synza prioritizes operator administration, activity inspection, and basic operational metrics. Customer self-service is a separate surface under [[openCustomerPortal]].

Current records answer what is true now. The activity log answers which selected occurrences happened. It does not determine assignments, access, allowance balances, or invoice amounts.

- Use `synza_activity_log` for selected durable activity records.
- MRR, churn, reactivation classification, revenue, and financial-growth reporting are excluded.
- This scope adds no complete payment history, standalone PaymentIntent recording, refunds, disputes, orders, seats, or accounting reports.
- [[ideas#Deferred#Deferred usage analytics|Historical usage analytics]] remains deferred.
- No complete security audit, tamper-proof storage, billing replay, hosted service, or administrative mutation API is selected.

## Actions

Inspection explains billing without initiating provider work or changing access.

| Action                   | Business result                                                           | Owning contract                                                                                    |
| ------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Inspect current billing  | Read Customer, assignment, allowance, and provider-observation summaries. | [[customer#Customer summaries]], [[invoice#List invoices]], [[paymentMethod#List payment methods]] |
| Inspect billing activity | Read selected retained occurrences with their scope and coverage limits.  | [[activity#Activity records]], [[activity#Activity inspection]]                                    |
| Inspect activity metrics | Read defined counts from current records or retained occurrences.         | [[activity#Activity metrics]]                                                                      |

These actions select no dashboard layout, method signatures, native browser access, or managed export.

## Activity inspection

Inspection reads selected history and operational metrics. Existing Customer and financial query shapes remain unchanged.

- A unified inspection view can combine current records and selected activity without one shared table or an event-sourced billing engine. Current records cannot reconstruct overwritten or uncaptured occurrences.
- Activity inspection includes selected occurrences retained after Customer deletion under [[activity#Retention and deletion]].
- Current-Customer queries retain their documented scope. They do not become post-deletion activity APIs.
- The host authorizes inspection under [[authorization#Native data access]]. Keep data server-side.
- Disclose capture coverage, retention limits, and unavailable details. Missing history is not zero.
- A historical record grants no access or allocation and authorizes no billing replay.

Select event filters, ordering, pagination, and metric definitions before implementing activity reads.

## Activity records

One activity record describes one selected occurrence, not the latest state of a mutable resource.

- Distinguish accepted billing changes, provider observations, and processing outcomes. A processed webhook can produce no billing change.
- Define the identities, historical details, and correlations needed for each selected record. Within retained coverage, current joins must not silently replace historical values.
- Reuse existing top-level identity fields and retained immutable Plan-version terms. Put only mutable historical facts and required extra correlations in `details`; do not duplicate facts those references preserve.
- Retain `recordedAt`, applicable original native identities, and selected historical details. Keep recording time distinct from business-effective time; unknown effective time remains unknown.
- Within retained coverage, a later occurrence adds a record rather than rewriting an earlier outcome.
- Corrections distinguish what Synza accepted from later evidence. Their representation remains unselected; they do not backdate access or repeat billing.
- Reentry must not duplicate one occurrence. A separate processing attempt is not necessarily a duplicate occurrence.
- Deduplicate the actual accepted transition, verified source occurrence, or receipt claim. Repeated eligibility changes and future intents remain distinct occurrences; `(kind, resource)` is not unique.
- Keep raw provider payloads and credentials out of activity details. [[webhookProcessing#Retention and removal]] defines receipt diagnostics.

The selected kinds do not include every profile update, usage deduction, read, or processing attempt.

Use the existing activity table and columns. The selected kinds require no additional table, column, or universal occurrence key.

## Activity kinds

Core decides which accepted occurrence requires activity. The adapter verifies provider facts; decoding incoming facts does not itself create activity.

The first 12 kinds describe accepted core changes. `invoice.attention_required` describes a verified observation. `webhook.processing_failed` describes a confirmed processing failure.

| Kind                               | Capture boundary and safe details                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `customer.created`                 | Accept native Customer creation; retain its original native identity. Profile updates are not creation.                                                                                                 |
| `customer.deleted`                 | Accept operational deletion; retain the original native Customer identity without restoring its lookup.                                                                                                 |
| `catalog.plan_version_published`   | Accept readiness for one exact Plan version; retain Plan/version identity. Publication is not globally atomic across versions.                                                                          |
| `subscription.activated`           | Accept a new assignment through Start, default, or fallback; retain assignment, exact version, and applied cycle when recurring.                                                                        |
| `subscription.replaced`            | Accept source replacement and target activation together; retain both assignment identities and exact versions. Emit one replacement, not additional activation and ending records for the same change. |
| `subscription.change_scheduled`    | Accept confirmed future Plan or same-assignment cycle intent; retain the source, exact target/version or cycle, and agreed boundary.                                                                    |
| `subscription.end_scheduled`       | Accept confirmed future End; retain the assignment and verified boundary. Scheduling is not termination.                                                                                                |
| `subscription.intent_cleared`      | Accept clearance of confirmed future intent through Resume, supersession, or verified clearance; retain the cleared intent and assignment.                                                              |
| `subscription.selection_closed`    | Close an unactivated, nonconfirmed pending target; retain selection identity and safe closure reason. Infer neither refund nor nonpayment. Confirmed future intent uses `subscription.intent_cleared`.  |
| `subscription.eligibility_changed` | Accept verified eligible/ineligible transition on the same assignment; retain previous and accepted eligibility. Not every provider status update or clock cutoff is such a transition.                 |
| `subscription.ended`               | Accept verified terminal ending; retain the assignment and safe terminal reason. `unpaid` and cutoff passage alone are not terminal evidence. Replacement uses its single replacement record.           |
| `purchase.accepted`                | Accept a verified one-time purchase and its grants once; retain purchase identity, exact version, and accepted terms.                                                                                   |
| `invoice.attention_required`       | Verify payment failure, required authentication, or finalization failure with an actionable outcome; retain invoice/source reference, condition, and safe action type.                                  |
| `webhook.processing_failed`        | Accept confirmed failure under the current receipt claim; retain receipt/source reference and safe failure category. Unknown acceptance is not failure.                                                 |

There is no automatic raw-webhook-to-kind map. One delivery can produce no selected occurrence or several distinct accepted changes. Commands and provider-free operations also produce activity.

For [[subscription#Cancel and move to Free]], an explicitly selected Free Plan is a replacement. An automatic Free default is a separate activation after End. See [[selectPlan#Cancellation scenarios]].

[[storage#Activity acceptance]] owns atomic capture and duplicate safety for selected accepted-change records.

Invoice attention records the first verified observation of each actionable condition per invoice within retained coverage. A different condition adds a record. Another attempt, action, or recurrence of the same condition does not. This is not a payment attempt history. Store the invoice ID and safe action type, not raw payment or authentication URLs.

[[webhookProcessing#Failure and continuation]] owns conditional failure recording and failure-history limits.

## Acceptance and failures

Mutable receipts under [[webhookProcessing]] track processing ownership and the latest outcome, not complete attempt history or proof of a billing change. The activity log does not replace them.

[[webhook#Register handlers|Host handlers]] are best-effort callbacks. They can be lost and provide no durable history; they are not the activity capture path.

Current invoice and method observations retain their existing replacement rules under [[invoice#Synchronize invoice observations]] and [[paymentMethod#Synchronize saved payment methods]]. Their display updates do not rewrite retained occurrences.

## Activity metrics

Define each metric from an explicit population, source, and window before adding it.

Current counts use current records. Historical counts use retained occurrences with known capture coverage. Missing history is not zero.

Use `attemptCount` only for diagnosis. It counts accepted claims, not deliveries or failures. The latest failure state is not a failure history. No webhook count proves payment, access, or an accepted change.

No metric catalog or stored aggregates are selected. Basic metrics do not reintroduce financial-growth reporting.

## Retention and deletion

Customer Delete removes operational billing records but preserves selected activity. Initially, Synza provides no automatic age-based expiry.

Activity remains scoped to the original native identity. Public-ID reuse transfers no history and restores no operational Customer lookup.

Records can accumulate without automatic expiry. This is not a permanent archive guarantee. Redaction rules remain unselected.

Activity policies do not authorize new billing work or remove independently required billing, recovery, and terminal-protection evidence. [[customer#Delete a Customer]] owns operational deletion; [[authorization#Native data access]] owns inspection.

Native identifiers and provider correlations can remain personal data.

## Acceptance scenarios

These scenarios apply the selected kinds without adding billing authority or complete-history guarantees.

| Scenario                                              | Required observation                                                                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Activation is selected for capture and accepted       | Preserve the activation record and related billing changes together.                                                                              |
| A required accepted-change record cannot be preserved | Do not claim successful local acceptance. Remote provider effects remain a separate boundary.                                                     |
| A delivery repeats an activation selected for capture | Add no second activation record or allowance grant.                                                                                               |
| A captured processing failure is followed by success  | The receipt shows the latest success; retained failure activity remains unchanged. A cleared receipt failure cannot reconstruct missing activity. |
| A webhook is processed without a billing change       | Do not label processing completion as activation or payment.                                                                                      |
| Current invoice or method details change              | Refresh current observations under their existing rules; do not silently change the meaning of retained activity.                                 |
| Later evidence corrects a recorded observation        | Distinguish the correction from an accepted transition. Do not backdate access.                                                                   |
| A Customer is deleted                                 | Remove operational records while preserving selected activity under the original native identity.                                                 |
| A public Customer ID is reused after deletion         | Transfer no earlier activity to the new native identity.                                                                                          |
| A retained record ages                                | Age alone does not cause automatic expiry.                                                                                                        |
| A dashboard read or callback fails                    | Billing and required activity stay accepted. Repeat no billing work to repair the display.                                                        |
| A replacement activates a target and ends its source  | Capture one `subscription.replaced`, not extra activation and ending records for that change.                                                     |
| A pending unconfirmed target closes                   | Capture `subscription.selection_closed`; infer no refund or nonpayment.                                                                           |
| Resume or supersession clears confirmed future intent | Capture `subscription.intent_cleared`, not pending-selection closure.                                                                             |
| A verified invoice attention occurrence repeats       | Capture it once with a safe actionable reference; invoice display conversion is independent.                                                      |
| Receipt failure acceptance is unknown                 | Record no confirmed failure. A later success must not rewrite an earlier retained failure.                                                        |

## Contract owners

Activity inspection does not create another billing policy or acceptance path.

| Concern                                | Owner                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Current summaries                      | [[customer#Customer summaries]], [[invoice#List invoices]], [[paymentMethod#List payment methods]] |
| Selected history and activity reads    | [[activity#Activity inspection]]                                                                   |
| Current provider observations          | [[invoice#Synchronize invoice observations]], [[paymentMethod#Synchronize saved payment methods]]  |
| Customer identity and deletion         | [[customer]], [[customerLifecycle]]                                                                |
| Assignment and allowance decisions     | [[subscription]], [[entitlement]]                                                                  |
| Atomic activity capture                | [[storage#Activity acceptance]]                                                                    |
| Receipt claims and processing outcomes | [[webhookProcessing]]                                                                              |
| Data exposure                          | [[authorization]]                                                                                  |

## References

These references explain product scope, not a required schema or proof of deployed behavior.

| Reference                                                                                                                                                                       | Useful distinction                                                                                                     | Evidence limit                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [Better Auth dashboard](https://www.better-auth.com/docs/infrastructure/plugins/dashboard) and [audit logs](https://www.better-auth.com/docs/infrastructure/plugins/audit-logs) | Administration, activity analytics, and selected action history are separate from core auth.                           | Hosted history completeness and deletion effects were not verified. Plan-dependent retention is not a Synza default.           |
| Stripe Billing analytics                                                                                                                                                        | Provider business metrics overlap MRR and churn needs. Synza instead explains local billing state and activity.        | [[stripe#Provider references]] owns provider evidence. Metric definitions differ; no private storage model is inferred.        |
| [Polar customer management](https://polar.sh/docs/features/customer-management#delete-a-customer)                                                                               | Past orders and subscriptions remain after deletion; anonymization is separate.                                        | Inspected source queues cancellation. Documentation does not prove synchronous completion, anonymity, or indefinite retention. |
| [Polar field guide](https://polar.sh/field-guide?page=m-event)                                                                                                                  | Its usage-event engine derives meters, credits, and invoice amounts from events. This is not an operator activity log. | The guide presents an early-access direction, not verified current Synza or Polar behavior.                                    |
