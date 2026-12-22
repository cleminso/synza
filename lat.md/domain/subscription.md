# Subscriptions

An assignment gives a Customer the terms of one exact Plan version. A selection requests terms. Only activation grants allowances. Eligibility determines whether the Customer can use them.

## Contents

Use [[billingApi#Client commands]] for command inputs and [[selectPlan]] for examples.

- [Subscription command decisions](#subscription-command-decisions)
- [New subscriptions](#new-subscriptions)
- [Change a Plan](#change-a-plan)
- [Change the billing cycle](#change-the-billing-cycle)
- [Cancel and move to Free](#cancel-and-move-to-free)
- [Resume](#resume)
- [Select the current Plan](#select-the-current-plan)
- [Scheduled activation](#scheduled-activation)
- [Renewal and payment failure](#renewal-and-payment-failure)
- [Trial access](#trial-access)
- [Pending payments and unknown outcomes](#pending-payments-and-unknown-outcomes)
- [Subscription results](#subscription-results)
- [Change currency](#change-currency)

## Subscription command decisions

`subscribe` selects a Plan and cycle. `cancel` stops renewal. `resume` withdraws a confirmed End or Change. Name the assigned paid Plan for both commands.

1. Match the Customer, Plan and Group. Separate the assignment from any confirmed End or Change.
2. Check [[subscription#Pending payments and unknown outcomes|unresolved work]] before starting a purchase or reporting success.
3. Use the matrices below. Authorize the [[authorization#Host boundary|actual effect]] before Subscription writes or provider requests.
4. Verify provider facts. Commands and notifications use the same [[storage#Acceptance composition|Core acceptance rules]].

| Current agreement | Future intent | Request | Outcome |
| --- | --- | --- | --- |
| None, including ended history only | None | Select Free or paid | Start. Never reopen an ended assignment. |
| Free A | None | Select Free B after B replaces A in the Group catalog | Replace A immediately. Grant B's full allowances. |
| Free | None | Select paid | Start paid. Keep Free until activation. |
| Free or paid | None | Select assigned Plan and cycle | No change. |
| Paid | None | Select another paid Plan | Apply [[subscription#Change a Plan#Change timing]] or [[subscription#Change currency]]. |
| Paid | None | Select another cycle of the same Plan | [[subscription#Change the billing cycle]]. |
| Paid | None | `cancel` | Request End without selecting a target. |
| Paid | None | Select Free in the same Group | Request End with a [scheduled Free downgrade](#cancel-and-move-to-free). |
| Paid | None | `resume` | No change. |
| Free / no current assignment for the named Plan | Any | `cancel` or `resume` | `CONFLICT` for Free; `NOT_FOUND` if absent. |

Keep at most one confirmed future action: End with or without a Free target, or a scheduled paid Change. A pending payment is neither.

| Request | End confirmed | Change scheduled |
| --- | --- | --- |
| Select assigned Plan and cycle | `CONFLICT` | `CONFLICT` |
| `resume` | Clear End | Withdraw Change |
| `cancel` | Keep cutoff and any scheduled Free target | Replace Change with End |
| Select Free before cutoff | Schedule Free at the existing cutoff | Replace Change with End and schedule Free |
| Select paid terms for the next cycle | Replace End with Change | Keep an identical target and boundary. Otherwise replace the target. |
| Immediate upgrade | Withdraw End and upgrade | Withdraw Change and upgrade |

Verify that the old action no longer applies before confirming its replacement. If only withdrawal succeeds, report the actual purchase outcome. Never infer that the old action was restored. Repeats create no charge or activity.

## New subscriptions

Free Starts activate immediately without provider work. Evaluate selection against the assignments present after [[customer#Free defaults|Customer setup]].

For paid Starts, authorize the current eligible Customer default, not a specific instrument. An eligible replacement can be used. Use Checkout when none qualifies, when `forceCheckout: true` or when [[authorization#Host boundary|disclosure]] requires it.

Using the Customer default for initial payment must not fix it for renewals unless the agreement or provider requires this. Respect existing agreement preferences. See [[stripe#Payment route selection]].

### Billing cycle selection

Select a recurring choice by `interval` and `intervalCount`. Use [[catalog#Set prices and billing cycles|declared amounts]], never a caller-supplied amount or provider Price ID.

| Input | Decision |
| --- | --- |
| One recurring choice | Infer its interval if omitted. |
| Multiple declared choices | Require the interval even if only one choice is ready. |
| Count omitted | Use `1`. A quarterly-only offer requires `month, 3`. |
| Unavailable cycle or one-time Plan | Reject. |
| Free with interval, count or `forceCheckout: true` | `INVALID_INPUT`, including reselection. |

### Plan selection

The Caller selects the target. Synza matches existing agreements and selections by logical Plan before Group. Do not assign the same Plan twice or accept competing assignments in one Group. Distinct ungrouped Plans and different Groups can coexist.

Use [[catalog#Publish and update Plans#Purchase selection]] for new targets and [[customer#Free defaults]] for defaults. Honor the authorized Customer, source, target version, cycle, price, inclusions and timing across publication, retries and reconciliation. A shared provider Price does not identify an agreement.

### Activation

Verify ownership, the selected terms and the required result. A browser return, payment alone or an eligible source does not establish target activation.

| Selection | Required result |
| --- | --- |
| Paid Start | Initial payment satisfied or not required. Selected terms apply. Do not activate at or after an effective End cutoff. |
| Immediate paid Change | Required payment satisfied and selected Change applied. |
| Scheduled paid Change | [[subscription#Scheduled activation]]. |
| Free after End | [Verified termination](#cancel-and-move-to-free). A scheduled Free target takes precedence over a default. |

Accept activation and [[entitlement#Grant allocations|all grants]] together once, even across competing commands and notifications. Repeated confirmation preserves consumption and reset anchors. Pending, scheduled and closed targets grant nothing. Keep the source and its balances until replacement, subject to independent restrictions and cutoffs.

## Change a Plan

Explain the charge, timing and allowance replacement before the Customer chooses a different Plan.

### Paid change admission

Determine [[subscription#Change a Plan#Change timing|timing]] first. Check only the matching column for a new paid replacement or cycle change. Refusal leaves existing access, confirmed intent and payment continuation unchanged.

| Verified source | Immediate replacement | Schedule a Plan or cycle |
| --- | --- | --- |
| Active paid agreement | Permit | Permit |
| Payment recovery in progress | Refuse. Do not schedule instead. | Permit |
| Existing trial | Refuse | Permit only at a verified, supported paid-term boundary |
| Verified ineligibility outside payment recovery, or termination | Refuse | Refuse |
| Source status unknown | Do not initiate | Do not initiate |

Require [[subscription#Subscription command decisions|compatible commitments]] and provider support. Refuse unsupported combinations. Scheduling authorizes future terms, not access. See [[subscription#Scheduled activation]] and [[stripe#Subscription operations]].

### Change timing

Core determines timing. Compare prices only for the same currency, interval and count. Never normalize prices across cycles.

| Paid selection | Apply |
| --- | --- |
| Different Plan, same cycle, higher amount | Immediately on verified application and payment |
| Different Plan, same cycle, equal or lower amount | At the current term's end |
| Different interval or count, same or different Plan | At the current term's end |

Refuse unsupported changes. Do not substitute another timing.

### Change charging

Use the agreed billing cycle for the target. Billing dates do not determine allowance resets.

| Change | Financial consequence | Billing date |
| --- | --- | --- |
| Immediate, same cycle | Invoice the net adjustment for remaining service now. | Keep existing date. |
| Scheduled | No mid-term adjustment. Bill a full target cycle at the boundary. | Start at the boundary. |

Use provider proration, collection and debt treatment. Do not require source Invoice settlement, inspect debt history for admission or calculate independent credits. Zero, credit-settled or no-invoice adjustments can qualify. Credits do not imply a cash refund or debt settlement.

### Replacement allowances

Fresh means ending the source, activating the target and granting full target allowances together. Start target resets at accepted activation. Different reset intervals do not prevent replacement.

Stop use of source allowances. Do not transfer balances, reverse accepted usage or change unrelated allocations. See [[allowance#Reset and lifecycle ordering]].

| Accepted change | Allowances |
| --- | --- |
| Replacement, including a prorated upgrade | Full target grant, regardless of amount collected. |
| Renewal, cycle change, Resume, restoration or trial conversion | Preserve consumption and reset schedule. See [[entitlement#Reset recurring allowances]]. |

## Change the billing cycle

Apply [[subscription#Change a Plan#Paid change admission]] to ready choices on the assigned version. Schedule the switch without proration or a new grant.

| Annual billing for a monthly assignment | Decision |
| --- | --- |
| Included in the assigned version but published later | Permit the switch once ready. |
| Introduced in another version | Refuse the switch. Do not change the assigned terms. |

Keep the applied cycle until [[subscription#Scheduled activation]]. Withdrawal leaves the applied cycle unchanged. Preserve consumption and reset dates. Record the [[activity#Activity kinds|applied change]] once.

## Cancel and move to Free

On a paid assignment, `cancel` requests End. Selecting Free in the same Group also names the next Plan. Neither refunds a charge or withdraws a purchase.

| Request | On verified End scheduling |
| --- | --- |
| `cancel` | Record the cutoff. Do not add or remove a Free target. |
| `subscribe` to the Group's Free Plan | Schedule the selected published version at the verified cutoff, with or without `default: true`. Free requires no provider price or paid phase. |

1. Return `scheduled` after confirmation. Keep eligible paid access until cutoff. Repeating the same request preserves the cutoff and selection.
2. At cutoff, stop paid access. Reject new Free selections until termination. Do not grant Free on cutoff alone.
3. At verified termination, including provider cancellation, apply the first matching row:

| Local selection | Result |
| --- | --- |
| Scheduled Free target | Replace the paid assignment with that exact version once. Do not consult the current default. |
| No scheduled Free target and an eligible [Free default](customer.md#free-defaults) | End the paid assignment and activate the current default. |
| Neither | End the paid assignment. Grant nothing. |

Only a confirmed selection counts. An ungrouped add-on has no Group default. Temporary ineligibility is not termination.

## Resume

Clearing End also clears its scheduled Free target. If the verified cutoff moves, the target follows it. Resume can also withdraw a scheduled paid Change. It cannot start a purchase or restore a terminated assignment.

Clearing End and restoring access are separate decisions. Before the cutoff, preserve existing eligibility unless verified facts restrict it. After access stops, require [[subscription#Renewal and payment failure|verified restoration]] even if End has cleared.

## Select the current Plan

Keep the assigned version and currency even if the catalog changes. A no-op creates no charge, grant, activity or withdrawal. See [[subscription#Subscription command decisions]] for conflicting intent.

## Scheduled activation

For paid Changes, require verified application and recurring eligibility at or after the boundary. Accept renewal collection risk. Do not require separate Invoice settlement. For Free, use [[subscription#Cancel and move to Free]].

Activate an eligible, verified target even if its Invoice is still draft. Application does not prove payment. If collection later fails, apply [[subscription#Renewal and payment failure]] to the accepted target.

The boundary alone does not end eligible source access. Keep an applied but ineligible target available for verification. Do not infer withdrawal from a missing schedule alone.

## Renewal and payment failure

An assignment identifies the Plan version. Eligibility permits use of its allowances. A cutoff stops access even if eligibility has not changed.

Confirmation of an effective cutoff succeeds without restoring access. Blocked access alone is not a processing failure. Keep any unresolved required work retryable.

```text
Existing assignment
  ├─ Eligible → Ineligible   Stop access. Keep the assignment.
  ├─ Ineligible → Eligible   Restore access to the same assignment.
  ├─ Eligibility unchanged   Refresh verified billing observations only.
  └─ Terminated              Apply scheduled Free first, otherwise the eligible default.
```

Renewal and eligibility changes preserve consumption and [[entitlement#Reset recurring allowances|reset anchors]]. Neither creates a new grant. Temporary ineligibility is not termination.

| Evidence | Access |
| --- | --- |
| Verified renewal | Update the observed billing period. Keep the agreement. |
| Payment recovery in progress or verification unavailable | Preserve accepted eligibility. Do not activate, restore or invent an expiry. |
| Open or unfinalized Invoice alone | Neither proves nor blocks eligibility. Apply [[subscription#Scheduled activation]] to a scheduled target. |
| Verified ineligibility | Stop access even if a replacement or its payment remains unresolved. |
| Verified eligible status, matching assigned terms, no effective cutoff or successor | Restore the same assignment. Settlement of every historical invoice is not required. |

Decide existing access separately from target payment. Never restore while assignment ownership or succession remains uncertain. See [[stripe#Verification by operation#Lifecycle changes]] and [[subscription#Cancel and move to Free]].

## Trial access

An existing mapped trial can grant access under its verified terms. Apply normal allowances and cutoffs. Trial dates alone do not revoke access. Synza does not create trials or decide trial qualification.

## Pending payments and unknown outcomes

Prevent duplicate financial obligations, not repeated attempts. Continue the original payment even if the Customer default, `forceCheckout` or return URL changes. None authorizes a second purchase.

| Situation | Required outcome |
| --- | --- |
| Repeated or concurrent request for the same unresolved purchase | Continue the original purchase on its authorized terms when possible. Report uncertainty if the outcome is unknown. |
| Competing purchase | Return `CONFLICT` while a conflicting obligation remains or can still arise. Do not abandon the original purchase. Allow unrelated work. |
| Definitive rejection, expiry or withdrawal | Permit another purchase once no conflicting obligation remains or can arise. Check whether the original already qualified for activation. |
| Lost response, interruption or uncertain acceptance | Reconcile verified evidence. Missing evidence or elapsed time alone proves neither failure nor permission to charge again. |
| Upgrade awaiting payment | Reject competing Plan selections, including Free. Allow `cancel` only if the provider can confirm End independently. Do not void the payment. |
| Pending upgrade applies after End was confirmed | Verify the successor's cutoff. Preserve End. If evidence conflicts, report uncertainty. |
| Cancel or Resume outcome unknown | Verify the current outcome. Do not execute the opposite request while conflicting work can still apply. |
| Overlapping commands | No guaranteed winner or submission order. Reconcile verified outcomes. A subsequent request must respect completed changes. |
| Late confirmation | Preserve successors, restrictions, existing grants and consumption. Retain financial attribution without reopening closed selections. |

Commands, verified notifications and reconciliation use the same acceptance criteria. Persistent uncertainty can require manual investigation. See [[stripe#Remote execution and local acceptance]]. No automatic recovery or compensation is promised.

Reauthorize each request. Internal retries must not affect a successor or a new Customer that reuses a public ID. Open selections do not prevent [[customer#Delete a Customer]]. A new submission after termination can start a new purchase; it is not a replay of an earlier command.

For Cancel and Resume, confirm the current outcome, not which request caused it. A newly authorized repeat may continue the same intention. Never execute an earlier intention to satisfy its opposite.

## Subscription results

Report accepted outcomes, not raw provider responses. A success status alone does not establish access. See [[billingApi#Shared representations]] and [[billingApi#Shared errors]].

| Result | Meaning |
| --- | --- |
| `accepted` | The requested local outcome is confirmed, including a valid no-op. |
| `scheduled` | Future intent or End is confirmed. |
| `interaction_required` | Continue the original payment through `paymentUrl` or `requiredAction`. Reauthorize navigation under [[billingApi#Return destinations]]. |
| `pending` | Known unfinished work without immediate interaction. |
| `PAYMENT_REQUIRED` | Interaction is required but no usable continuation is available. |
| `CONFLICT` | The request conflicts with an agreement or unresolved work. |
| `OUTCOME_UNKNOWN` | Execution or acceptance is uncertain. |

`paymentUrl` carries verified Checkout or hosted Invoice navigation. Otherwise it is null. The optional interaction summary includes `invoiceId`, `currency`, `status`, nullable `hostedUrl` and safe-integer `totalAmount` in minor units. If any required field is missing or unsafe, omit the summary and keep the continuation.

If finalization blocks collection, return a safe reason or corrective action. A failure does not authorize another purchase or change existing intent. [[subscription#Renewal and payment failure]] governs access.

## Change currency

Require explicit End, verified termination, then a separate Start. Do not migrate an assignment, cancel unrelated service or initiate payment from a notification.

Apply the usual Free default rule. A service gap is possible. Failed Start does not restore the source or provide an FX credit.

Integrations enforce provider restrictions across otherwise independent agreements. See [[stripe#Currency changes]].
