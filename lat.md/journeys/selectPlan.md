# Select a Plan

An authorized Caller selects a Plan. Synza resolves current billing state, verifies provider work, and accepts the related local changes.

## Contents

[[subscription]] owns lifecycle rules. [[subscription#Subscription results]] defines accepted, scheduled, interaction, and pending results.

- [Request and result](#request-and-result)
- [Selection flow](#selection-flow)
- [Future selection and activation](#future-selection-and-activation)
- [Start and Change scenarios](#start-and-change-scenarios)
- [Cancellation scenarios](#cancellation-scenarios)
- [Resume scenarios](#resume-scenarios)
- [Renewal and payment failure scenarios](#renewal-and-payment-failure-scenarios)
- [Failure and continuation](#failure-and-continuation)

## Request and result

Use [[subscription#New subscriptions|subscribe]] with the [[subscription#New subscriptions#Billing cycle selection|billing cycle]] and optional [[subscription#Change a Plan#Change timing|timing override]]. One-time Plans use [[purchase#Buy a Plan|purchase]] instead.

Each row starts independently with the [[catalog#Set prices and billing cycles|example catalog]]. Paid selections use monthly billing unless stated otherwise. Assume valid input, no other pending work, and no currency conflict. Results describe the requested change, not access.

| Current state                                 | Selection                                                         | Action and command result                                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| No assignment                                 | Go; Checkout is ready                                             | Start. Return `interaction_required` with `paymentUrl`. Grant nothing yet.                                                               |
| Go Checkout still open                        | Same target and cycle                                             | Continue the original Checkout if navigation is still approved. Do not create a second Session.                                          |
| Go Checkout still open                        | Go Plus                                                           | Return `CONFLICT`. Keep Go Checkout open. Create no Go Plus selection or Session.                                                        |
| Go assigned                                   | Same Plan and cycle                                               | No-op. Return `accepted`. Keep the assigned version, consumption, and reset schedule.                                                    |
| Go assigned; End pending                      | Same Plan and cycle                                               | Resume. Return `accepted` after confirming clearance.                                                                                    |
| Go assigned; End pending                      | Go Plus                                                           | Return `CONFLICT` before capturing a target or changing Stripe. Preserve End.                                                            |
| Go assigned; Change scheduled                 | Current Go Plan and cycle                                         | Resume. Clear the confirmed future intent, not the assignment.                                                                           |
| Go assigned; Go Plus confirmed for period end | Repeat Go Plus and its cycle without `timing` or with `periodEnd` | Return `scheduled`. Keep the original boundary. No immediate charge, schedule replacement, or duplicate activity.                        |
| Go assigned; Go Plus confirmed for period end | Repeat Go Plus and its cycle with `timing: "immediate"`           | Replace the schedule under [[subscription#Replace a scheduled change]]. Activate Go Plus only after verifying payment and applied terms. |
| Monthly Go assigned                           | Yearly Go on the assigned version                                 | Change cycle. Return `scheduled` after confirmation. Do not replace Go or refill credits.                                                |
| Go assigned                                   | Free                                                              | Schedule End. Return `scheduled` after confirming the cutoff. Do not activate Free yet.                                                  |
| Previous Go assignment ended                  | Go again                                                          | Evaluate a new Start, not Resume. Do not restore the old assignment.                                                                     |

## Selection flow

Commands and provider notifications use the same local acceptance rules; only commands initiate the requested provider changes.

1. Authorize the Customer and required destinations under [[billingApi#Customer resolution]] and [[billingApi#Return destinations]].
2. Resolve [[subscription#Pending payments and unknown outcomes|known pending work]] and the action. Apply [[subscription#Change a Plan#Change with pending End|pending-End]] and [[subscription#Change the billing cycle|cycle-change]] conflict rules.
3. Before selection, explain [[subscription#Change a Plan|allowance effects]] and any [[subscription#Replace a scheduled change|replacement of an old Change schedule]].
4. For a new selection, resolve timing and capture the [[subscription#New subscriptions#Plan selection|target, cycle, terms, and source]]. Confirm local acceptance of the selection and required [[stripe#Operation identity and correlation|provider references]] before dispatch.
5. Perform required provider work outside database retries. Verify payment and applied terms under [[stripe#Subscription operations]].
6. Apply the result only to the intended Customer and assignment. Preserve any successor. Accept related billing changes and required activity together under [[storage#Acceptance composition]].
7. Run applicable [[webhook#Handler execution|host handlers]] after acceptance. Return the command result.

## Future selection and activation

Provider notifications or a later command verify whether confirmed future intent has applied.

For a target assignment, verify [[subscription#Replace a scheduled change#Scheduled activation|activation conditions]], then accept the replacement and [[subscription#Change a Plan#Replacement allowances|Fresh allowances]] together. A [[subscription#Change the billing cycle|same-assignment cycle change]] instead updates its applied cycle without replacement.

## Start and Change scenarios

Commands and [[webhook#Supported events|Stripe events]] can establish the same outcome. Apply [[stripe#Verification by operation]] once the facts are available. Record [[activity#Activity kinds|activity]] for each accepted change, not each delivery.

| Initial state                                                           | Command or example event                                     | Verified outcome and billing change                                                                         | Activity                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Existing Customer, empty Group                                          | `upsertCustomer`                                             | Assign the eligible Free default and grant its allowances.                                                  | `subscription.activated`              |
| No assignment; direct Start                                             | `invoice.paid`                                               | Initial invoice paid and selected terms applied. Activate and grant once.                                   | `subscription.activated`              |
| No assignment; Checkout Start                                           | Browser returns from Checkout                                | Navigation proves nothing. Keep the selection pending until verified.                                       | None from navigation                  |
| Checkout Start still pending                                            | `checkout.session.completed`                                 | Payment satisfied or not required; selected terms applied. Activate and grant once.                         | `subscription.activated`              |
| Free assignment; paid target                                            | `subscribe`                                                  | Paid Start checks pass. Replace Free and grant the paid allowances.                                         | `subscription.replaced`               |
| Immediate paid Change pending                                           | `invoice.paid`                                               | Stripe still reports a pending update. Preserve source balances. Grant nothing for the target.              | None for payment alone                |
| Same Change                                                             | `customer.subscription.pending_update_applied`               | Payment verified and target applied. Replace the source and grant Fresh allowances once.                    | `subscription.replaced`               |
| Unconfirmed Change expires                                              | `customer.subscription.pending_update_expired`               | Verify terminal failure and rule out activation. Close the pending target. Keep source accounting.          | `subscription.selection_closed`       |
| Paid Change at period end                                               | `subscription_schedule.updated`                              | Confirm target and boundary. Keep the source. Grant nothing early.                                          | `subscription.change_scheduled`       |
| Paid Change due; Stripe unavailable                                     | `report` for one unit                                        | If the source is eligible with 20 units and no cutoff, deduct from it. Leave 19. Grant no target units.     | None for the boundary alone           |
| Scheduled paid target is due                                            | `customer.subscription.updated`                              | Target phase applies and eligibility is verified. Replace the source and start Fresh allowances.            | `subscription.replaced`               |
| Same Plan, different cycle                                              | `subscribe`                                                  | Confirm the new cycle at the current term's end. Keep the current cycle until it changes.                   | `subscription.change_scheduled`       |
| Monthly Go switches to quarterly; 19 credits remain and no reset is due | `customer.subscription.updated` confirms the new cycle twice | Show one assigned quarterly Go, no scheduled duplicate, and 19 credits. Keep the assignment and next reset. | No activation or replacement activity |

See [[subscription#New subscriptions#Activation]], [[subscription#Change a Plan#Replacement allowances]] and [[subscription#Replace a scheduled change#Scheduled activation]]. Source eligibility and cutoffs still apply while a target is pending.

## Cancellation scenarios

With two ungrouped paid add-ons, call `cancel` twice for one before its cutoff. Expect one scheduled End and one `subscription.end_scheduled` activity. The other add-on keeps its access, consumption, and reset schedule.

These [[webhook#Supported events|Stripe events]] prompt [[stripe#Verification by operation#Lifecycle changes|verification]]. Record [[activity#Activity kinds|activity]] for the accepted change, not the delivery.

| Scenario                                   | Example Stripe event            | Verified outcome                                              | Subscription activity                                          |
| ------------------------------------------ | ------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------- |
| Schedule End with or without a Free target | `customer.subscription.updated` | Confirm the cutoff. Do not activate Free.                     | `subscription.end_scheduled`                                   |
| Cutoff passes without verified termination | None required                   | Stop paid access. Do not activate Free.                       | None for the cutoff alone                                      |
| Customer selected Free                     | `customer.subscription.deleted` | End the paid assignment and activate the captured Free Plan.  | `subscription.replaced`                                        |
| No selection; eligible Free default        | `customer.subscription.deleted` | End the paid assignment and activate the default.             | `subscription.ended` and `subscription.activated`              |
| No selection and no eligible default       | `customer.subscription.deleted` | End the paid assignment without a grant.                      | `subscription.ended`                                           |
| Stripe reports `unpaid`                    | `customer.subscription.updated` | Stop paid eligibility. Keep the assignment. No Free fallback. | `subscription.eligibility_changed` only if eligibility changed |
| Termination arrives again                  | `customer.subscription.deleted` | Preserve the accepted result and any consumed Free units.     | No duplicate activity                                          |

See [[subscription#Cancel and move to Free]] and [[customer#Free defaults]].

## Resume scenarios

[[subscription#Resume]] clears confirmed future intent. It does not restore an ended assignment. Preserve balances and reset schedules.

For “Keep subscription”, call `billing.resume({ customerId, planId })` on the server. If the displayed assignment has ended and no current assignment exists, return `NOT_FOUND`. Do not start Checkout or charge the Customer.

If Go Plus is scheduled to switch to Go, resume Go Plus. After confirmed clearance, the [[customer#Customer summaries|Customer summary]] retains Go Plus and no longer lists scheduled Go. Repeating Resume creates no activity.

| Initial state                             | Command or example event          | Verified outcome and billing change                                                                         | Activity                                              |
| ----------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| End with a Free fallback                  | Select the current Plan and cycle | Verify no `cancel_at` and no period-end cancellation. Clear End and its fallback.                           | `subscription.intent_cleared`                         |
| Scheduled Change                          | `subscription_schedule.released`  | Verify the pending Change was cleared, not applied. Keep the current assignment.                            | `subscription.intent_cleared`                         |
| Old schedule cleared; new Change fails    | `subscribe`                       | Keep the original error code and include `previousScheduleCleared: true`. Do not restore the old schedule.  | `subscription.intent_cleared` for the old Change only |
| Old schedule cleared; new payment pending | `subscribe`                       | Return `pending` with `previousScheduleCleared: true` when no interaction is needed. Grant no target units. | `subscription.intent_cleared` for the old Change only |
| Clearance already accepted                | Repeat Resume                     | No provider change or new grant.                                                                            | None                                                  |

## Renewal and payment failure scenarios

Check [[subscription#Renewal and payment failure|eligibility]] separately from [[invoice#Payment attention]]. These examples assume no End or replacement cutoff. Normal allowance resets still apply.

| Initial state                   | Example Stripe event            | Verified outcome and billing change                                                                                             | Activity                           |
| ------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Eligible assignment renews      | `customer.subscription.updated` | The bound item's period advances. Update both dates. The subscription remains `active`. Keep access and the allowance schedule. | None for renewal alone             |
| Renewal invoice paid            | `invoice.paid`                  | Payment alone does not refill units or restart the reset schedule.                                                              | None for payment alone             |
| Renewal payment fails           | `invoice.payment_failed`        | Subscription remains `active`. Keep access and expose the verified payment action.                                              | `invoice.attention_required`       |
| Renewal invoice cannot finalize | `invoice.finalization_failed`   | Subscription remains `active`. Keep access and expose the corrective action.                                                    | `invoice.attention_required`       |
| Eligible assignment             | `customer.subscription.updated` | Verify `past_due`. Stop paid access without ending the assignment.                                                              | `subscription.eligibility_changed` |
| Same assignment, now ineligible | `customer.subscription.updated` | Verify `active`, ownership and matching terms. Restore access without a new grant.                                              | `subscription.eligibility_changed` |

One delivery can establish both actionable invoice attention and an eligibility change. Record each distinct occurrence once.

## Failure and continuation

Distinguish [[subscription#Pending payments and unknown outcomes|known pending work]] from [[billingApi#Shared errors|uncertain execution]]. A lost response does not prove failure.

| Observation                                                                                      | Result or next step                                                                                                                      | Forbidden effect                                                                    |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| The authority has not confirmed whether it saved the selection                                   | Report `OUTCOME_UNKNOWN`.                                                                                                                | Do not dispatch the payment request.                                                |
| Two backends start monthly Go for `org_123` before either receives a Stripe response             | Use one selection. Only one caller initiates payment.                                                                                    | Do not dispatch a second independent payment request.                               |
| Stripe processes a direct Start. The response is lost and the default card is removed.           | Verify the original direct payment. Keep the selection open if the outcome is unknown.                                                   | Do not switch to Checkout or repeat an uncertain charge.                            |
| Stripe may have created Checkout. The response is lost and a default card is added.              | Check retained links and Session references under [[stripe#Operation identity and correlation]]. A missing match does not prove failure. | Do not charge the card or create another Session while the outcome is unknown.      |
| The target invoice is paid, but Stripe still shows a pending update and no interaction is needed | Return `pending`. Keep the source assignment and balances.                                                                               | Do not grant target units from invoice payment alone.                               |
| Payment requires Customer action, but no usable continuation remains                             | Report `PAYMENT_REQUIRED`. Verify terminal failure separately before closing the selection.                                              | Do not infer closure from a missing URL.                                            |
| Stripe applied the target, but Jazz rejected the local transaction for a confirmed conflict      | Read current facts and reevaluate under [[stripe#Remote execution and local acceptance]].                                                | Do not repeat the Stripe mutation or overwrite a successor.                         |
| A webhook accepts the replacement before the command response arrives                            | Recognize the accepted replacement. Preserve any consumption since activation.                                                           | Do not grant again, restart the reset schedule, or repeat the replacement activity. |
