# Subscriptions

An assignment gives a Customer the terms of one exact Plan version. A selection requests terms. Only activation grants allowances. Eligibility determines whether the Customer can use them.

## Contents

Use [[billingApi#Client commands]] for command inputs and [[selectPlan]] for examples.

- [Assignment, commitment and decision](#assignment-commitment-and-decision)
- [Subscription command decisions](#subscription-command-decisions)
  - [Assignment and future action](#assignment-and-future-action)
  - [Eligibility, payment and uncertainty](#eligibility-payment-and-uncertainty)
- [Billing and allowances](#billing-and-allowances)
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

## Assignment, commitment and decision

Separate what the Customer has, what Synza must preserve and what the command may do. These are business concepts, not three required records.

| Concept | Question | Immediate Upgrade example |
| --- | --- | --- |
| Assignment | Which exact Plan version is assigned? | Basic version 2 remains assigned until replacement or termination. Eligibility controls access. |
| Commitment | Which authorized intent must survive interruption? | The reservation identifies Pro version 3, the selected cycle and the original Basic assignment. |
| Decision | What may this command do? | Upgrade immediately, continue the original adjustment or refuse conflicting work. |

```text
Command → Decide and authorize → Reserve the replacement
Provider response or recovery → Verify application, payment and eligibility
Core acceptance → If permitted, activate Pro once with Fresh allowances
```

Read these dimensions together for one commercial position. They describe decisions, not required storage fields. Not every combination is valid.

| Dimension | Possible facts | What to decide |
| --- | --- | --- |
| Assignment | None, Free, paid | Which version and cycle apply now? |
| Eligibility | Eligible or ineligible, subject to cutoff | Can the Customer use this assignment's allowances? |
| Billing condition | Active, trial, recovering, restricted, terminated, unknown | What does the latest verified evidence permit? |
| Confirmed future action | None, Plan Change, cycle Change, End with or without a Free successor | Which commitment must survive a failed replacement? |
| Payment | None, pending Start, pending Upgrade | Which original payment needs attention? |
| Execution | Confirmed or unresolved for each operation | What can Synza safely report or repeat? |

```text
Customer → Group or ungrouped Plan
           ├─ Current assignment → applied terms, eligibility, allowances
           ├─ Confirmed future action → Change or End
           │                                    └─ optional Free successor
           └─ Unfinished work → payment or mutation under verification
```

Match the logical Plan before the Group under [[subscription#New subscriptions#Plan selection]]. Keep at most one current assignment and one confirmed future action per position. A pending payment is not a future action. A reservation does not prove dispatch.

For example, a paid assignment can retain eligible access during recovery. An Upgrade can await payment while End is confirmed. A provider can apply a scheduled target before Synza can activate it. See [[subscription#Scheduled activation]].

## Subscription command decisions

`subscribe` selects a Plan and cycle. `cancel` stops renewal. `resume` withdraws a confirmed End or Change. Name the assigned paid Plan for both commands.

Authorize the [[authorization#Host boundary|actual effect]] before its writes or provider requests. Commands and notifications use the same acceptance criteria.

```text
Identify the original Customer, position and requested effect
  → Same unfinished work? Continue it under the original terms.
  → New work? Read the assignment matrix, then apply all relevant conditions.
  → Check provider support before mutation. Never substitute another effect.
  → Verify the outcome. Accept each commercial change once.
```

Apply verified restrictions and cutoffs independently of target payment. A refusal of new work must not abandon an existing obligation. Uncertainty blocks conflicting work, not independent positions subject to [[stripe#Currency changes]].

### Assignment and future action

Read one row per position. The next matrix limits new work. “Replace” means one supported direct replacement, not withdrawal followed by another request. A dash means the operation does not apply.

| Current state | Paid Start | Immediate Upgrade | Scheduled Plan Change | Cycle Change | Cancel | Resume | Select Free |
| --- | --- | --- | --- | --- | --- | --- | --- |
| None, including ended history only | Start | — | — | — | Not found | Not found | Start |
| Free | Start; retain Free until activation | — | — | — | Conflict | Conflict | Keep or replace Fresh |
| Paid, no future action | — | Upgrade | Schedule | Schedule | End | No-op | End with Free |
| Plan Change scheduled | — | Resume first | Keep identical or replace | Replace | Replace with End | Withdraw Change | Replace with End and Free |
| Cycle Change scheduled | — | Resume first | Replace | Keep identical or replace | Replace with End | Withdraw Change | Replace with End and Free |
| Subscription-controlled End | — | Resume first | Resume first | Resume first | Verify cutoff | Clear End | Use existing cutoff |
| Schedule-controlled End | — | Resume first | Replace End | Replace End | Verify cutoff | Clear End | Use existing cutoff |
| Paid target applied, awaiting eligibility | — | Conflict | Conflict | Conflict | Verify End | Clear End only | Conflict |

“Resume first” means `CONFLICT` until explicit Resume. Determine the column by [[subscription#Change a Plan#Change timing]]. Use [[subscription#Change the billing cycle]] for the same Plan and [[subscription#Change currency]] instead of replacement across currencies.

For either End row, Cancel preserves any selected Free version. Resume clears End and its Free target. Select Free before the cutoff for activation on verified termination. After termination, resolve [[subscription#Cancel and move to Free|succession]] before considering a new Start.

Selecting the assigned Plan and cycle does not withdraw an intent. It is a no-op without conflict; return `CONFLICT` with a confirmed End or scheduled Change. For an absent named assignment, Cancel and Resume return `NOT_FOUND`. See [[subscription#Subscription results]].

Replace future intent directly where supported. Confirm the replacement before reporting it. A definitive refusal preserves the previous commitment. Reconcile uncertainty before another conflicting mutation. Repeats add no charge or activity.

Never attach or edit a Schedule to remove Subscription-controlled End. Attachment could leave renewal enabled if the edit fails. Direct paid replacement of Schedule-controlled End or Change requires [[authorization#Host boundary|withdrawal authorization]], not a separate Resume.

### Eligibility, payment and uncertainty

Apply these conditions to the requested effect. “Verify” requires the assignment, authority and provider support from the preceding matrix. It does not guarantee success. “Block” excludes new conflicting work, not verification.

| Condition | New Upgrade | New Plan or cycle schedule | Cancel | Resume | Select Free | Preserve or continue |
| --- | --- | --- | --- | --- | --- | --- |
| Active | Permit | Permit | Verify | Verify | Verify | Accepted terms |
| Mapped trial | Block | Supported paid-term boundary only | Verify | Verify | Verify | Trial terms and grants |
| Payment recovery | Block | Permit | Verify | Verify | Verify | Existing eligibility; no restoration |
| Restricted | Block | Block | Verify | Verify | Verify End | Restriction until verified restoration |
| Pending or uncertain paid Start | Block | Block | No assigned paid target | No assigned paid target | Block competing selection | Same Start; retain any Free source |
| Verified pending Upgrade | Block | Block | Verify independently | Verify End clearance only | Block | Original adjustment and eligible source |
| Pending Upgrade with attached Schedule | Block | Block | Refuse | Require provider support | Block | Adjustment across release |
| Upgrade execution uncertain | Block | Block | Verify original update first | No contradictory mutation | Block | Same Upgrade |
| Schedule edit uncertain | Block | Block | Verify original edit first | No contradictory mutation | Block competing selection | Same edit and last confirmed intent |
| Cancel uncertain | Block | Block | Verify End | Block | No competing selection | Original intent and any Free target |
| Resume uncertain | Block | Block | Block opposite mutation | Verify clearance | Block | Last confirmed intent until verified |
| Required evidence unavailable | Block | Block | Do not claim End | Do not claim clearance | Do not claim selection | Preserve accepted facts; report uncertainty |

Do not initiate another Start while the original obligation can arise. For an identified repeat use [[subscription#Pending payments and unknown outcomes]]. A missing provider response is not a refusal. A known unfinished payment is not the same as unknown execution.

Provider attachment alone requires no Resume. An owned final release phase permits Upgrade under [[stripe#Subscription operations]], even though an attached pending Upgrade limits cancellation. Do not infer withdrawal from detachment.

## Billing and allowances

Billing follows the accepted agreement. Allowance resets are independent of billing periods. [[subscription#Change a Plan#Replacement allowances]] defines Fresh and preservation.

| Action | Billing | Allowances |
| --- | --- | --- |
| Free Start | None | Fresh |
| Paid Start | Full target period | Fresh at activation |
| Immediate upgrade, same cycle | Unused-service credit; full target period from reset anchor | Fresh at activation |
| Downgrade | Full target cycle at next renewal | Fresh at activation |
| Different Plan and cycle | Full target cycle at next renewal | Fresh at activation |
| Same Plan, different cycle | New cycle at next renewal | Preserve |
| Renewal | Existing recurring terms | Preserve reset schedule |
| Cancel | Stop resulting agreement's renewal; payment remains | Preserve until cutoff, subject to eligibility |
| Resume | Withdraw confirmed future intent | Preserve |
| Payment recovery | Existing agreement | Preserve eligibility and restrictions |
| Restoration | Existing agreement | Preserve consumption |
| Definitively failed upgrade | Preserve source; no target obligation remains | Preserve |
| Pending or uncertain upgrade | Continue or verify original obligation | Preserve source |
| Termination | End agreement; no automatic refund/debt settlement | Fresh Free successor if eligible, otherwise none |

Use [[storage#Acceptance composition]] for atomic acceptance. Read the table below with [[activity#Activity kinds]] and [[entitlement#Grant allocations]]. Activity names omit the `subscription.` prefix. Record each accepted transition once, not each request or delivery.

| Accepted transition | Assignment and allowance effect | Activity for this transition |
| --- | --- | --- |
| Start without a source | Activate Fresh | `activated` |
| Plan replacement, including Free to paid | Replace source and activate Fresh together | `replaced` |
| Schedule paid terms | No grant | `change_scheduled` |
| Supersede confirmed paid terms | Keep source and consumption | `intent_cleared` and the new intent |
| Apply cycle only | Same assignment, consumption and reset anchors | `cycle_changed` |
| Confirm End | Record cutoff; no grant | `end_scheduled` |
| Select Free for End | Retain exact version; no grant | `change_scheduled` |
| Resume a confirmed intent | Withdraw intent; do not refill or infer restoration | `intent_cleared` |
| Verified eligibility change | Block or restore use of the same grants | `eligibility_changed` |
| Terminate with selected Free | Replace with exact Free version, Fresh | `replaced` only |
| Terminate without selected Free | End; activate eligible default Fresh if present | `ended`, then `activated` if applicable |
| Repeat acceptance or close unconfirmed work | No new grant or refill | None for the repeat or closure |

## New subscriptions

Free Starts activate immediately without provider work. Evaluate selection against the assignments present after [[customer#Free defaults|Customer setup]].

Paid Starts support payment authentication and continuation. [[authorization#Host boundary]] owns consent and disclosure; [[stripe#Payment route selection]] owns Direct and Checkout routing and payment preferences.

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

Match agreements and selections by logical Plan before Group. Allow no duplicate Plan or competing Group assignments. Different Groups and distinct ungrouped Plans can coexist.

Use [[catalog#Publish and update Plans#Purchase selection]] and [[customer#Free defaults]]. Preserve authorized ownership, source, version, cycle, price, inclusions and timing across continuation. Shared provider Prices do not identify agreements.

### Activation

Verify ownership, the selected terms and the required result. A browser return, payment alone or an eligible source does not establish target activation.

| Selection | Required result |
| --- | --- |
| Paid Start | Initial payment satisfied or not required. Selected terms apply. |
| Immediate paid Change | Required payment satisfied and selected Change applied. |
| Scheduled paid Change | [[subscription#Scheduled activation]]. |
| Free after End | [Verified termination](#cancel-and-move-to-free). A scheduled Free target takes precedence over a default. |

Accept activation and [[entitlement#Grant allocations|all grants]] together once. Repeated acceptance preserves consumption and reset anchors. Pending, scheduled and closed targets grant nothing. Preserve the source subject to restrictions and cutoffs.

Paid activation must precede the resulting agreement's verified End cutoff, not a superseded source cutoff. This does not block a Free successor after verified termination.

Subscription does not depend on Invoice synchronization or local Invoice summaries. An integration can inspect provider Invoices when required to establish payment evidence.

## Change a Plan

Explain the charge, timing and allowance replacement before the Customer chooses a different Plan.

### Paid change admission

Determine [[subscription#Change a Plan#Change timing|timing]] first; check only the matching column. Refusal preserves access, confirmed intent and payment continuation.

| Verified source | Immediate replacement | Schedule a Plan or cycle |
| --- | --- | --- |
| Active paid agreement | Permit | Permit |
| Payment recovery in progress | Refuse. Do not schedule instead. | Permit |
| Existing trial | Refuse | Permit only at a verified, supported paid-term boundary |
| Verified ineligibility outside payment recovery, or termination | Refuse | Refuse |
| Source status unknown | Do not initiate | Do not initiate |

Require [[subscription#Subscription command decisions|compatible commitments]] and [[stripe#Subscription operations|provider support]]. Scheduling grants no access. Refuse unsupported changes; never substitute another timing.

Reject `forceCheckout: true` for a new paid Change. It does not change an existing payment.

### Change timing

Compare prices only for the same currency, interval and count. Never normalize prices across cycles or rank Plans.

| Paid selection | Apply |
| --- | --- |
| Different Plan, same cycle, higher amount | Immediately on verified application and payment |
| Different Plan, same cycle, equal or lower amount | At the current term's end |
| Different interval or count, same or different Plan | At the current term's end |

### Change charging

An immediate same-cycle upgrade credits unused source service and charges a full target period from the provider's verified reset anchor.

Delayed authentication does not restart the billed period. Scheduled changes have no mid-term adjustment.

Use ordinary provider proration, collection and debt treatment. Require no source Invoice settlement or debt-history inspection; calculate no independent credits. Zero-due or credit-settled payments can qualify. Credits imply neither cash refund nor debt settlement.

### Replacement allowances

Fresh means full accepted allowances with reset schedules anchored to accepted commercial activation. No prior assignment is required; prior consumption is not inherited.

Replacement ends the source and activates Fresh target allowances together, even with different reset intervals. Do not transfer balances, reverse accepted usage or change unrelated allocations.

Preserve means keeping allocation identity, consumption and reset schedule, including during trial conversion. See [[entitlement#Reset recurring allowances]] and [[allowance#Reset and lifecycle ordering]].

## Change the billing cycle

Apply [[subscription#Change a Plan#Paid change admission]] to ready choices on the assigned version. Schedule the switch without proration or a new grant.

| Annual billing for a monthly assignment | Decision |
| --- | --- |
| Included in the assigned version but published later | Permit the switch once ready. |
| Introduced in another version | Refuse the switch. Do not change the assigned terms. |

Keep the applied cycle until [[subscription#Scheduled activation]]. Withdrawal leaves it unchanged. Record the [[activity#Activity kinds|applied change]] once.

## Cancel and move to Free

Cancel stops renewal of the resulting paid agreement. Selecting Free in its Group also names the successor. Neither refunds nor withdraws payment.

| Request | On verified End scheduling |
| --- | --- |
| `cancel` | Record the cutoff. Do not add or remove a Free target. |
| `subscribe` to the Group's Free Plan | Schedule that published version at cutoff, regardless of `default`. No provider price or paid phase. |

1. Confirm End as `scheduled`. Repeats preserve cancellation intent and the selected successor, not a fixed termination date.
2. Keep eligible access until cutoff, then stop it. Allow no new Free selection or grant until verified termination.
3. At verified termination, including provider cancellation, apply the first matching row:

| Local selection | Result |
| --- | --- |
| Scheduled Free target | Activate that exact version once, not the current default. |
| No scheduled Free target and an eligible [Free default](customer.md#free-defaults) | End the paid assignment and activate the current default. |
| Neither | End the paid assignment. Grant nothing. |

An ungrouped add-on has no Group default.

Upgrade application can move the cutoff. Accept its verified value with activation; a selected Free successor follows it.

## Resume

Resume clears End and its Free target, or withdraws a scheduled paid Change. It neither purchases nor restores a terminated assignment.

Preserve accepted eligibility and restrictions. After access stops, require [[subscription#Renewal and payment failure|verified restoration]] even if End cleared.

## Select the current Plan

Catalog changes do not replace assigned terms. No-ops add no charge, grant, activity or withdrawal. [[subscription#Subscription command decisions]] governs conflicting intent.

## Scheduled activation

For paid Changes, require verified application and recurring eligibility at or after the boundary, not separate Invoice settlement. Accept renewal collection risk even with a draft Invoice; later failure follows [[subscription#Renewal and payment failure]].

The boundary alone does not end source access. Retain an ineligible applied target for verification. Missing provider scheduling alone does not prove withdrawal.

An identical confirmed selection before its boundary needs no provider request when no mutation is unresolved. At or after the boundary, inconclusive application returns `OUTCOME_UNKNOWN`. Keep deliveries retryable. Preserve confirmed intent until replacement or withdrawal is verified.

If replacement or withdrawal overlaps a repeat, report `scheduled` only if one authoritative decision confirmed the requested target and its agreement together. A later change does not invalidate that decision. Do not combine an earlier target with a successor's agreement.

After verified application but before commercial activation, permit independently verified Cancel against the locally assigned Plan. Resume can clear that End only. Neither command withdraws the applied target. Reject competing changes and explicit Free selection. Preserve the cutoff on activation and apply normal [[subscription#Cancel and move to Free|termination and fallback]].

## Renewal and payment failure

Eligibility controls access to the assignment's allowances. Ineligibility retains the agreement; termination follows [[subscription#Cancel and move to Free]]. Confirming a cutoff or its removal does not itself restore access.

| Evidence | Access |
| --- | --- |
| Verified renewal | Update the observed billing period. Keep the agreement. |
| Payment recovery in progress or verification unavailable | Preserve accepted eligibility. Do not activate, restore or invent an expiry. |
| Open or unfinalized Invoice alone | Neither proves nor blocks eligibility. Apply [[subscription#Scheduled activation]] to a scheduled target. |
| Verified ineligibility | Stop access even if a replacement or its payment remains unresolved. |
| Verified eligible status, matching assigned terms, no effective cutoff or successor | Restore the same assignment. Settlement of every historical invoice is not required. |

Decide existing access separately from target payment. Never restore with uncertain ownership or succession. [[stripe#Verification by operation#Lifecycle changes]] owns provider evidence.

## Trial access

An existing mapped trial can grant access under its verified terms. Apply normal allowances and cutoffs. Trial dates alone do not revoke access. Synza does not create trials or decide trial qualification.

## Pending payments and unknown outcomes

Prevent duplicate financial obligations, not repeated attempts. Continue the original payment even if the Customer default, `forceCheckout` or return URL changes. None authorizes a second purchase.

| Situation | Required outcome |
| --- | --- |
| Same unresolved purchase, including concurrent requests | Continue the original authorized purchase when possible; otherwise report uncertainty. |
| Competing purchase | `CONFLICT` while the original obligation remains or can arise. Allow unrelated work. |
| Definitive rejection or verified closure without activation | Preserve source. Permit another purchase only after excluding any conflicting obligation. |
| Authentication required, processing or a failed payment attempt | Not definitive failure. Continue the original obligation or verify its outcome. |
| Lost response, interruption or uncertain acceptance | Verify the outcome. Missing evidence, reported expiration and elapsed time do not prove closure or authorize another charge. |
| Upgrade awaiting payment | Reject competing selections, including Free. Permit independently verified Cancel without voiding payment. |
| Upgrade reserved, execution uncertain | Verify the original update before a conflicting mutation. The reservation alone does not permit Cancel. |
| Pending upgrade applies after End was confirmed | Preserve End under [[subscription#Cancel and move to Free]]. If evidence conflicts, report uncertainty. |
| Cancel or Resume outcome unknown | Verify the current outcome. Do not execute the opposite request while conflicting work can still apply. |
| Overlapping commands | No guaranteed winner or order. Subsequent requests respect completed changes. |
| Late confirmation | Preserve successors, restrictions, existing grants and consumption. Retain financial attribution without reopening closed selections. |

To continue an unfinished payment, call `subscribe` for the same Customer, Plan and cycle. Do not start another payment to resolve an uncertain result.

If `cancel` cannot confirm End, tell the Customer that renewal may still occur. Retry `cancel` only for the same authorized assignment. If conflicting work still blocks cancellation, ask an authorized operator to [[stripe#Remote execution and local acceptance|investigate with Stripe]]. Do not use `resume` to unblock cancellation.

Persistent uncertainty, including [[stripe#Subscription operations|unconfirmed Schedule attachment]], can require manual investigation. No automatic recovery or compensation is promised.

Verify upgrade and source renewal independently. Upgrade expiry proves neither renewal payment nor eligibility.

Reauthorize each request. Retries must not affect successors or replacement Customers. Open selections do not prevent [[customer#Delete a Customer]]. A new submission after termination is a new purchase, not replay.

For Cancel and Resume, confirm the current outcome, not its originating request. Newly authorized repeats can continue that intent. Never execute an earlier intent to satisfy its opposite.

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

If finalization blocks collection, return a safe reason or corrective action. A failure does not authorize another purchase or change existing intent. [[subscription#Renewal and payment failure]] governs access.

## Change currency

Require explicit End, verified termination, then a separate Start. Do not migrate an assignment, cancel unrelated service or initiate payment from a notification.

Apply the usual Free default rule. A service gap is possible. Failed Start does not restore the source or provide an FX credit.

Integrations enforce provider restrictions across otherwise independent agreements. See [[stripe#Currency changes]].
