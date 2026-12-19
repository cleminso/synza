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
- [Replace a scheduled change](#replace-a-scheduled-change)
- [Renewal and payment failure](#renewal-and-payment-failure)
- [Trial access](#trial-access)
- [Pending payments and unknown outcomes](#pending-payments-and-unknown-outcomes)
- [Subscription results](#subscription-results)
- [Change currency](#change-currency)

## Subscription command decisions

Authorize the [[authorization#Host boundary|commercial effect]]. `subscribe` selects a Plan. `cancel` requests End. Only `resume` requests withdrawal without a replacement. Each command targets one Customer.

| Current agreement | Future intent | Request | Outcome |
| --- | --- | --- | --- |
| None, including ended history only | None | Select Free or paid | Start. Never reopen an ended assignment. |
| Free | None | Select another Free Plan | Replace immediately. |
| Free | None | Select paid | Start paid. Keep Free until activation. |
| Free or paid | None | Select assigned Plan and cycle | No change. |
| Paid | None | Select another paid Plan | Apply [[subscription#Change a Plan#Change timing]] or [[subscription#Change currency]]. |
| Paid | None | Select another cycle of the same Plan | [[subscription#Change the billing cycle]]. |
| Paid | None | Select Free or `cancel` | [[subscription#Cancel and move to Free]]. |
| Paid | None | `resume` | No change. |
| Free / no current assignment for the named Plan | Any | `cancel` or `resume` | `CONFLICT` for Free; `NOT_FOUND` if absent. |

Existing commitments change these outcomes:

| Current agreement | Future intent | Request | Outcome |
| --- | --- | --- | --- |
| Paid | End or Change | Select assigned Plan and cycle | `CONFLICT`. Require explicit Resume. |
| Paid | End or Change | `resume` current Plan | Withdraw confirmed intent. |
| Paid | End or Change | `cancel` | Keep End or supersede Change with End. No separate Resume. |
| Paid | End | Repeat selected Free fallback | Keep cutoff and captured terms. |
| Paid | End | Select a different Free fallback | `CONFLICT`. Require Resume first. |
| Paid | End | Select another paid Plan | [[subscription#Change a Plan#Change with pending End]]. |
| Paid | Scheduled Change | Repeat target and cycle, timing omitted or `periodEnd` | Keep the confirmed boundary. No new charge or activity. |
| Paid | Scheduled Change | Select Free | Request End with the Free fallback under [[subscription#Cancel and move to Free]]. |
| Paid | Scheduled Change | Select another paid Plan or request immediate replacement | [[subscription#Replace a scheduled change]]. |
| Paid | End or conflicting Change | Request a new cycle on the assigned Plan | `CONFLICT`. |

Unresolved work is not confirmed intent. Apply [[subscription#Pending payments and unknown outcomes]] before reporting success, including a no-op.

## New subscriptions

Free Starts activate immediately without provider work. At Customer creation, apply [[customer#Free defaults|initial selection precedence]].

For paid Starts, use the eligible, authorized Customer default. Use Checkout when none qualifies, when `forceCheckout: true` or when [[authorization#Host boundary|disclosure]] requires it.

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
| Scheduled paid Change | [[subscription#Replace a scheduled change#Scheduled activation]]. |
| Free fallback | See [[subscription#Cancel and move to Free]]. |

Accept activation and [[entitlement#Grant allocations|all grants]] together once, even across competing commands and notifications. Repeated confirmation preserves consumption and reset anchors. Pending, scheduled and closed targets grant nothing. Keep the source and its balances until replacement, subject to independent restrictions and cutoffs.

## Change a Plan

Explain the charge, timing, allowance replacement and effect on existing commitments before the Customer chooses a different Plan.

### Change timing

For a new paid replacement in the same currency, compare amounts only when both interval and count match. `timing` does not convert a Start, End or Resume into a paid Change.

| Different Plan | Omitted | `immediate` | `periodEnd` |
| --- | --- | --- | --- |
| Same cycle, higher amount | Immediate | Immediate | Schedule |
| Same cycle, equal or lower amount | Schedule | Refuse | Schedule |
| Different cycle | Schedule | Immediate if supported, otherwise refuse | Schedule |

Schedule at the current paid term's end. Never substitute another timing for an unsupported explicit request.

### Change charging

Use the agreed billing cycle for the target. Billing dates do not determine allowance resets.

| Change | Financial consequence | Billing date |
| --- | --- | --- |
| Immediate, same cycle | Invoice the net adjustment for remaining service now. | Keep existing date. |
| Immediate, different cycle | Credit unused source service and invoice a full target cycle now. | Start a new cycle now. |
| Scheduled | No mid-term adjustment. Bill a full target cycle at the boundary. | Start at the boundary. |

The source invoice need not be paid. Zero, credit-settled or no-invoice adjustments can qualify. Credits do not imply a cash refund or debt settlement.

### Replacement allowances

Fresh means ending the source, activating the target and granting full target allowances together. Start target resets at accepted activation. Different reset intervals do not prevent replacement.

Stop use of source allowances. Do not transfer balances, reverse accepted usage or change unrelated allocations. See [[allowance#Reset and lifecycle ordering]].

| Accepted change | Allowances |
| --- | --- |
| Replacement, including a prorated upgrade | Full target grant, regardless of amount collected. |
| Free A exhausted → Free B → Free A | Full B grant, then a new full A grant. Hosts control which replacements they offer. |
| Renewal, cycle change, Resume, restoration or trial conversion | Preserve consumption and reset schedule. See [[entitlement#Reset recurring allowances]]. |

### Change with pending End

An upgrade request does not authorize renewal of the existing Plan if the upgrade fails. Apply the [[subscription#Replace a scheduled change|commitment rule]] to End and any selected Free fallback.

## Change the billing cycle

Use only ready choices on the assigned version. A same-Plan cycle change takes effect at the verified paid-term boundary. Reject explicit `immediate`. There is no immediate charge, proration or replacement grant.

| Annual billing for a monthly assignment | Decision |
| --- | --- |
| Included in the assigned version but published later | Permit the switch once ready. |
| Introduced in another version | Refuse the switch. Do not change the assigned terms. |

Keep the applied cycle until the requested cycle takes effect. Withdrawal leaves the applied cycle unchanged. Record the [[activity#Activity kinds|applied change]] once.

## Cancel and move to Free

`cancel` requests period-end cancellation of the named paid Plan. Selecting Free in its Group also requests End and selects the fallback. Neither request implies a refund, payment reversal or guaranteed execution.

| Situation | Outcome |
| --- | --- |
| End confirmed | Return `scheduled`. Keep the verified cutoff and any selected fallback on repeat cancellation. |
| Future paid Change confirmed | Permit cancellation to supersede it. Confirm only when the Change no longer applies and End is established. |
| Upgrade unresolved | Permit the request. Stop renewal where supported. Do not promise withdrawal of the upgrade or its invoice. Report any uncertainty. |
| Before cutoff | Continue eligible access and normal accounting. |
| Cutoff reached, termination unverified | Stop paid access. Grant no fallback yet. |
| Termination verified | End the assignment. Activate the eligible selected Free version or, absent a selection, an eligible default under [[customer#Free defaults]]. Otherwise grant none. |

An ungrouped add-on has no fallback. Temporary ineligibility alone does not establish termination.

## Resume

Name the current paid Plan, not the future target. Confirm withdrawal of End and its fallback, or of the scheduled Change. Resume starts no purchase and cannot restore a terminated assignment.

Clearing End and restoring access are separate decisions. Before the cutoff, preserve existing eligibility unless verified facts restrict it. After access stops, require [[subscription#Renewal and payment failure|verified restoration]] even if End has cleared.

## Select the current Plan

Keep the assigned version and currency even if the catalog changes. A no-op creates no charge, grant, activity or withdrawal. See [[subscription#Subscription command decisions]] for conflicting intent.

## Replace a scheduled change

Preserve the existing commitment until its authorized replacement is established. If the provider cannot do this, refuse the combined Change. Require explicit Resume first. Cancellation can supersede a Change under [[subscription#Cancel and move to Free]].

| Request or result | Commitment |
| --- | --- |
| Replace a scheduled paid Plan with another scheduled Plan | Preserve the agreed boundary. |
| Request immediate application of a scheduled different Plan | Apply [[subscription#Change a Plan#Change timing]] and the commitment rule above. |
| Replacement fails or remains uncertain | Report confirmed changes, remaining commitments and unknown effects. Do not imply rollback or automatically restore prior intent. |

### Scheduled activation

At or after the agreed boundary, require verified application of the selected terms and recurring eligibility. Accept the same collection risk as renewal. Do not require independent settlement of the replacement invoice.

The boundary alone does not end eligible source access. Keep an applied but ineligible target available for verification. Do not infer withdrawal from a missing schedule alone. If the original target applies, discard a competing selection only when it can no longer take effect.

## Renewal and payment failure

Use accepted eligibility and explicit cutoffs, not an invoice date or provider availability, to decide ongoing access.

| Evidence | Access |
| --- | --- |
| Verified renewal | Update the observed billing period. Keep the agreement. |
| Invoice open or unfinalized, or verification unavailable | Preserve accepted eligibility. Do not invent an expiry. |
| Verified ineligibility | Stop access even if a replacement or its payment remains unresolved. |
| Verified eligible status, matching assigned terms, no effective cutoff or successor | Restore the same assignment. Settlement of every historical invoice is not required. |

See [[stripe#Verification by operation#Lifecycle changes]] for provider evidence. External Plan and Schedule import is unsupported.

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
| Cancel or Resume during uncertainty | Evaluate the requested outcome. Act where supported. Do not report success if known contradictory work leaves the outcome uncertain. Neither command guarantees eventual execution. |
| Overlapping commands | No guaranteed winner or submission order. Reconcile verified outcomes. A subsequent request must respect completed changes. |
| Late confirmation | Preserve successors, restrictions, existing grants and consumption. Retain financial attribution without reopening closed selections. |

Commands, verified notifications and reconciliation use the same acceptance criteria. Persistent uncertainty can require manual investigation. See [[stripe#Remote execution and local acceptance]]. No automatic recovery or compensation is promised.

Reauthorize each request. Internal retries must not affect a successor or a new Customer that reuses a public ID. Open selections do not prevent [[customer#Delete a Customer]]. A new submission after termination can start a new purchase; it is not a replay of an earlier command.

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

Apply ordinary fallback rules. A service gap is possible. Failed Start does not restore the source or provide an FX credit.

Integrations enforce provider restrictions across otherwise independent agreements. See [[stripe#Currency changes]].
