# Subscriptions

Use `subscribe` to select a Plan. On the server, use `cancel` to schedule End without a replacement or `resume` to withdraw a scheduled End or Change.

## Contents

Select a Plan through the authorized [[billingApi#Client commands|client]] or server API. [Subscription results](#subscription-results) defines outcomes; [[selectPlan]] gives the execution sequence.

- [New subscriptions](#new-subscriptions)
  - [Billing cycle selection](#billing-cycle-selection)
  - [Plan selection](#plan-selection)
  - [Activation](#activation)
- [Change a Plan](#change-a-plan)
  - [Change timing](#change-timing)
  - [Change charging](#change-charging)
  - [Replacement allowances](#replacement-allowances)
  - [Change with pending End](#change-with-pending-end)
- [Change the billing cycle](#change-the-billing-cycle)
- [Cancel and move to Free](#cancel-and-move-to-free)
- [Resume](#resume)
- [Select the current Plan](#select-the-current-plan)
- [Replace a scheduled change](#replace-a-scheduled-change)
  - [Scheduled activation](#scheduled-activation)
- [Renewal and payment failure](#renewal-and-payment-failure)
- [Trial access](#trial-access)
- [Subscription command decisions](#subscription-command-decisions)
- [Pending payments and unknown outcomes](#pending-payments-and-unknown-outcomes)
- [Subscription results](#subscription-results)
- [Change currency](#change-currency)

## New subscriptions

Free Plans activate immediately. Paid Plans use the Customer's supported default card, or return `paymentUrl` for Checkout.

For paid Start, `forceCheckout?: boolean` defaults to `false`. Set it to `true` to use Checkout even with a saved payment method. [[stripe#Payment route selection]] defines supported payment methods and required URLs.

If direct payment needs authentication, return its invoice or action. Continue that payment instead of creating another purchase or switching to Checkout.

### Billing cycle selection

For a paid subscription, `subscribe` selects a recurring Plan and a declared billing cycle. Free subscription selection remains supported.

For a Free Plan, reject `interval`, `intervalCount`, or `forceCheckout: true` with `INVALID_INPUT`, including when selecting the current Plan. Omit `forceCheckout` or set it to `false`. [[billingApi#Return destinations]] applies even when no Checkout is needed.

Select quarterly [[catalog#Set prices and billing cycles|Go]] for the workspace. The $28.50 charge covers three months. Credits reset monthly.

```ts
await billing.subscribe({
  customerId: "org_123",
  planId: "go",
  interval: "month",
  intervalCount: 3,
  successUrl,
  cancelUrl,
});
```

The Promise and Effect surfaces require an existing Customer and an explicit authorized `customerId`. Browser input omits `customerId`. [[billingApi#Customer resolution]], [[billingApi#Return destinations]], and [[billingApi#Shared errors]] apply.

- Resolve the amount from the selected exact version, not caller input.
- New targets use declared choices. Same-assignment cycle changes use only the assigned version's retained choices.
- Require `interval` for multiple choices. For one choice, infer its interval if omitted.
- An omitted `intervalCount` always means `1`, even for a single choice.
- Reject unavailable cycles and capture the selected terms.
- Do not expose provider Price IDs as selectors.

| Billing cycle | `interval` | `intervalCount` |
| ------------- | ---------- | --------------- |
| Monthly       | `month`    | `1`             |
| Quarterly     | `month`    | `3`             |
| Half-yearly   | `month`    | `6`             |
| Yearly        | `year`     | `1`             |

For a quarterly-only Plan, omitting `intervalCount` requests an unavailable monthly cycle. Reject the request. Allowance resets follow the inclusions. See [[subscription#Change the billing cycle]] for changes on the same assignment.

### Plan selection

A Subscription assigns one Customer to one exact Plan version. Select new targets under [[catalog#Publish and update Plans#Purchase selection]]; automatic Free defaults follow [[customer#Free defaults]].

Check current assignments and scheduled selections for the Plan before its Group. Do not accept duplicate assignments to one logical Plan. Synza selects the current assignment in the target Group; the host supplies no source. Different ungrouped Plans can coexist.

Before provider work, save the selection identity, Customer, version, `interval`, `intervalCount`, price, Feature terms, source, and resolved timing. Keep known payment links. Capture the future boundary when preparing the schedule, not when the request arrives.

Activation keeps the selection identity. Replacement creates another assignment, even when Stripe keeps the same Subscription ID. A shared Stripe Price neither identifies the local version nor authorizes a local-only version replacement. Publication and later calls do not change captured terms or existing payment resources.

End and Resume use the existing assignment without a target selection.

### Activation

Activate the assignment and grant its allowances together, once. Verify the Customer, selected terms, and required result.

Unactivated or closed selections grant no access or allocations. Access requires accepted activation and current eligibility; temporary ineligibility is not ending. Once-only activation uses the assignment identity, independently of event delivery deduplication.

| Operation             | Required result                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| Paid Start            | Initial payment is paid or not required, and the selected terms apply.                                   |
| Immediate paid Change | Required payment is satisfied and the target update has applied.                                         |
| Scheduled paid Change | The captured target phase applies at or after the agreed boundary, with an eligible subscription status. |

A Checkout URL or browser return does not activate a subscription. Payment alone is insufficient if the selected terms have not applied. Source `active` or `trialing` status cannot activate a replacement. [[stripe#Verification by operation]] defines provider checks.

Failed or pending activation keeps the source assignment and balances. Its access can still end under its existing status or cutoff.

For Direct Start, verify the current terms, not a future phase or an unapplied update. A scheduled End limits access to the verified [[subscription#Cancel and move to Free|cutoff]]. Do not activate at or after that cutoff.

## Change a Plan

A different Plan in the same Group replaces the source assignment. Free-to-Free is immediate; Free-to-paid follows [[subscription#New subscriptions]]; paid-to-Free follows [[subscription#Cancel and move to Free]].

For paid Plans in the same currency, use the rules below. Before selection, explain the new allowance grant, loss of source units, new reset schedule, and replacement of any scheduled Change.

### Change timing

`subscribe` accepts optional `timing: "immediate" | "periodEnd"` through the Promise, Effect, and browser surfaces. Apply the price-based default only to a new Change.

Upgrade from quarterly Go to quarterly Go Plus immediately:

```ts
await billing.subscribe({
  customerId: "org_123",
  planId: "go_plus",
  interval: "month",
  intervalCount: 3,
});
```

Or schedule the same upgrade for the end of the paid term:

```ts
await billing.subscribe({
  customerId: "org_123",
  planId: "go_plus",
  interval: "month",
  intervalCount: 3,
  timing: "periodEnd",
});
```

The override selects timing for new distinct same-currency paid replacements. It does not change Start, End, no-op, Resume, or same-Plan cycle-change rules.

| Requested timing | Supported target amount                  | Outcome                                                       |
| ---------------- | ---------------------------------------- | ------------------------------------------------------------- |
| Omitted          | Higher than the source amount            | Resolve to `immediate`.                                       |
| Omitted          | Lower than or equal to the source amount | Resolve to `periodEnd`.                                       |
| `immediate`      | Higher than the source amount            | Apply after verifying payment and target terms.               |
| `immediate`      | Lower than or equal to the source amount | Refuse before provider changes; do not silently schedule it.  |
| `periodEnd`      | Higher, equal, or lower                  | Confirm the change at the retained source billing-period end. |

Compare the normalized charge per cycle, not annualized prices or benefits. Monthly Go Plus ($40) → yearly Go ($108) defaults to immediate. The reverse defaults to period end.

Save the resolved timing. Continuing the selection does not recalculate it from newer declarations or prices.

Different currencies follow [[subscription#Change currency]].

### Change charging

Stripe calculates prorations and invoices for same-currency paid changes.

| Change                                             | Monetary result                                                                                              | Billing anchor                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Immediate, same `interval` and `intervalCount`     | Prorate unused source service and remaining target service; invoice the net adjustment now.                  | Keep the existing anchor.                         |
| Immediate, different `interval` or `intervalCount` | Credit unused source service and invoice a full target cycle now.                                            | Reset to the start of the target billing period.  |
| Period end                                         | No immediate Change charge or mid-period adjustment. Bill the full target interval at the retained boundary. | Start the target billing period at that boundary. |

Monthly → every three months uses the second row. Changing only the cycle on the same Plan instead follows [[subscription#Change the billing cycle]] at period end.

The source invoice need not be paid. Zero, credit-settled, and no-invoice Changes can qualify. [[stripe#Provider references|Proration credits]] do not automatically refund cash or cancel debt.

Billing dates alone do not determine allowance resets. Immediate-cancellation refunds and debt settlement are outside this scope.

### Replacement allowances

Every replacement uses Fresh: grant each full target allowance once and start its reset schedule at activation.

Fresh also applies to repeated Free-to-Free changes and prorated paid changes. The host decides which replacements to offer. Synza does not limit repeat replacements or scale grants by the amount paid.

End the source assignment, activate the target, and update Entitlements atomically. Replacement makes the source assignment's Entitlements ineligible; it does not change unrelated allocations.

Do not carry unused source units into the target or apply source deductions to it. Replacement must not undo accepted source deductions.

Different reset intervals do not prevent Change. Renewal, no-op, cycle changes, Resume, and restored access keep existing accounting; they grant no Fresh units.

| Example                                                 | Result                                         |
| ------------------------------------------------------- | ---------------------------------------------- |
| Go has 800 credits left when Go Plus activates | Grant 4,000 credits, not 4,800. |
| Free A exhausted → Free B → Free A in the same Group | Grant B's full allowance, then A's full allowance again. |
| Source exhausted; a prorated upgrade costs less than a full cycle | Grant the full target allowance on verified replacement. |
| Go Plus consumes 100 credits, then activation is confirmed again | Keep 3,900 credits and the original activation anchor. |

[[entitlement]] owns consumption and resets. [[allowance#Reset and lifecycle ordering]] covers reports and resets that race with replacement.

### Change with pending End

A pending End blocks a distinct-Plan Change with `CONFLICT`, before target capture or provider mutation.

Keep the assignment, balances, End cutoff, and selected Free fallback. Complete [[subscription#Resume]] before Change; unconfirmed clearance is insufficient.

After confirmed Resume, a failed or pending Change leaves the source resumed. Do not restore the removed End or Free fallback.

Example: Monthly Go has 200 credits remaining and a scheduled End.

1. Select monthly Go Plus: `CONFLICT`. Go and its End remain unchanged.
2. Select monthly Go: Resume removes End and its Free fallback. The workspace keeps 200 credits.
3. Select monthly Go Plus again. If payment fails, grant no Go Plus access or credits. Go can still renew.

## Change the billing cycle

A different recurring cycle on the assigned version applies at the verified current paid-term end. It does not replace the assignment.

- Select only a cycle on the assigned exact version. A newer version adds no choices to that assignment.
- Keep the pending cycle and its agreed boundary separate from the currently applied cycle.
- Keep the current cycle until Stripe confirms the new cycle at or after the agreed boundary.
- Make no immediate proration or mid-period charge.
- Preserve version, balances, consumption, and allowance anchors. Normal resets continue.
- Refuse a new cycle change during a pending End, a different scheduled change, or an unresolved paid selection. Do not replace that work.

For example, monthly Go has a confirmed switch to yearly Go. Selecting yearly again returns `scheduled` with the same boundary. Selecting quarterly returns `CONFLICT`. Selecting monthly requests [[subscription#Resume]].

Use a separate `synza_subscription` selection for the requested cycle on the same Plan version. Link `sourceAssignmentId` to the current assignment. Keep the requested cycle and `boundaryAt` on the selection. Schedule confirmation does not change the applied cycle.

On verified application, update the original assignment's cycle and close the selection together. Never activate the cycle selection as another assignment. Withdrawal closes the selection without changing the applied cycle. Neither outcome grants new units.

[[subscription#New subscriptions#Billing cycle selection]] defines cycle inputs. Billing-cycle changes alter neither Feature terms nor reset schedules.

## Cancel and move to Free

Selecting Free in the same Group schedules the paid assignment's End at period end. To schedule End without selecting a replacement, call `cancel` on the server.

```ts
await billing.cancel({ customerId: "org_123", planId: "go" });
```

`cancel` targets the Customer's current paid assignment for that Plan. It takes no timing option. Return `scheduled` for a confirmed period-end cancellation. If End is already scheduled for that assignment, preserve its cutoff and any selected Free fallback without another Stripe mutation or activity.

Internal retries target the original assignment, never a successor. An ungrouped add-on has no Free fallback. See [[subscription#Subscription command decisions]] for conflicts and missing assignments.

Paid access continues until the verified cutoff while the assignment remains eligible. Scheduling End keeps its identity, consumption, and reset schedule. Do not report failed or uncertain cancellation as completed.

At the cutoff, stop that assignment's paid access. Activate Free only after verifying provider termination. Use the selected Free target's captured terms, or an eligible [[customer#Free defaults|configured Free default]]. If none qualifies, grant none. Apply the fallback once and preserve unrelated access.

| Observation                                                  | Result                                                                                       |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Cutoff passes but provider termination is unverified         | Stop paid access; grant no Free allowance yet.                                               |
| Status becomes `unpaid`                                      | Stop paid eligibility, but do not release occupancy or activate Free from this status alone. |
| Termination is confirmed again after Free has consumed units | Preserve the Free assignment and its remaining units.                                        |

[[stripe#Verification by operation#Lifecycle changes]] defines both supported Stripe cancellation forms and their cutoff verification.

## Resume

Resume clears a pending cancellation or scheduled Change after provider confirmation.

```ts
await billing.resume({ customerId: "org_123", planId: "go" });
```

Pass the current paid Plan, not the scheduled target. `resume` needs no cycle and never starts a subscription or payment. Internal retries stay with the original assignment and intent. Clearing End also removes its selected Free fallback.

Return `accepted` after confirmed clearance and local acceptance, or when nothing is scheduled. See [[subscription#Subscription command decisions]] for conflicts and missing assignments.

Keep the assignment, version, balances, consumption, reset schedule, and unrelated future selections. If requested clearance is already confirmed, Resume is a no-op without another provider change.

Report failed or uncertain clearance. Successful provider changes are not automatically undone. A canceled subscription cannot Resume; start a new subscription.

## Select the current Plan

Selecting the assigned Plan and cycle is a no-op when nothing is pending, or Resume when End or a confirmed scheduled Change is pending.

Keep the assigned version and currency even if a newer version changes prices or Group. Make no new charge or grant, and do not restart the reset schedule.

After the assignment ends, selection evaluates a new Start; it does not restore the ended assignment. Same-Plan currency migration is unsupported.

## Replace a scheduled change

A new Change automatically replaces an existing Synza-owned Change schedule. Release the old schedule before establishing the new Change.

Explain that releasing the old schedule and creating the new Change are separate steps. If the new Change fails or payment remains pending, do not restore the old schedule automatically. Report the partial outcome; pending End still requires Resume.

If this call confirmed release and accepted local clearance, include `previousScheduleCleared: true` on the replacement result or [[billingApi#Shared errors|error]]. Keep the new Change's status or original error code. Omit the field when clearance is unconfirmed or this call cleared no schedule.

### Scheduled activation

A scheduled Plan grants no access or allowances before activation.

Keep the selected terms until verified withdrawal, replacement, or activation. Apply the [[subscription#New subscriptions#Activation|activation conditions]] at or after the agreed boundary. Free activation requires verified paid-source termination.

For a paid-to-paid Change, the scheduled boundary alone does not end source access. If target verification is unavailable, keep the source while it remains eligible. Respect any existing cutoff. Grant nothing from the target until activation.

Start the target's allowance schedule when Synza accepts activation, not at an earlier billing date. Grant no missed periods or automatic gap compensation.

## Renewal and payment failure

An accepted paid assignment keeps access while its accepted Stripe status is `active`, unless End or replacement has taken effect. [[subscription#Trial access]] covers `trialing`.

On verified renewal, update the [[customer#Customer summaries|observed billing period]] from the bound Stripe subscription item. Keep the same assignment. The period alone proves neither payment nor eligibility.

An unpaid or unfinalized renewal invoice does not itself stop access. Normal allowance resets continue independently of billing periods. Renewal and payment confirmation do not refill the current allowance or restart its clock.

Verified `past_due` or `unpaid` stops paid access. Restore the same assignment only after verifying an eligible status, matching terms, and no End or replacement cutoff in effect. Keep its consumption and reset schedule.

Same-assignment restoration does not require renewal-invoice evidence. Failed verification accepts no new status or expiry deadline. A later command or webhook can refresh provider state. [[stripe#Verification by operation#Lifecycle changes]] defines the checks.

External Plan, schedule, and subscription import remain unsupported.

## Trial access

An existing mapped assignment can provide access while its verified Stripe status is `trialing`.

Use its Plan allowances and normal resets. Trial-to-paid conversion keeps the assignment, consumed units, remaining balance, and reset schedule; it grants no Fresh units.

Synza adds no local trial-expiry cutoff; delayed status updates can delay access removal. Existing End and replacement cutoffs still apply.

Synza does not create or configure trials, or decide first-trial and repeat-trial qualification. Trial access does not replace the payment checks for a new paid Start or Plan replacement.

| Scenario                                        | Required observation                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| A mapped `trialing` assignment becomes `active` | Keep its assignment, balance, consumption, and reset schedule; grant no Fresh units. |
| A mapped trial becomes `paused`                 | Stop access without treating pause as termination or activating Free fallback.       |

## Subscription command decisions

Apply these decisions within the affected Group or ungrouped Plan. A confirmed schedule is not an unresolved payment. A conflict preserves existing work without capturing another selection or changing Stripe.

| Current state | Request | Result |
| --- | --- | --- |
| Unresolved paid selection (Checkout, direct payment, or pending Stripe update) | `subscribe` for the same target and cycle | Continue the original payment or update. Do not create another. |
| Unresolved paid selection | Competing target or cycle | `CONFLICT`. Keep any open Checkout Session. |
| Confirmed scheduled Change, including a cycle change | Repeat the same target and cycle with `timing` omitted or `periodEnd` | Return `scheduled`. Keep the boundary even for a higher-priced target. No schedule release, provider mutation, or duplicate activity. |
| Confirmed scheduled Change | Repeat the same target and cycle with explicit `immediate` | Apply [[subscription#Change a Plan#Change timing]] before releasing the schedule. Replace it only if immediate Change is supported. |
| End with a selected Free fallback | Select the same Free Plan again | Return `scheduled`. Keep the captured terms and cutoff. No new mutation or activity. |
| End with a selected Free fallback | Select a different Free Plan in the Group | `CONFLICT`. Resume before changing the fallback. |
| Current paid assignment with a scheduled Change or conflicting unresolved payment | `cancel` | `CONFLICT`. Do not clear the Change or payment. |
| Current paid assignment with a conflicting unresolved payment | `resume` | `CONFLICT`. Preserve the payment. |
| Current Free assignment | `cancel` or `resume` | `CONFLICT`. |
| No current assignment for the requested Plan, including ended history only | `cancel` or `resume` | `NOT_FOUND`. |

Selecting the assigned Plan and cycle during a scheduled Change or End remains [[subscription#Resume]]. A new Change that replaces a scheduled Change follows [[subscription#Replace a scheduled change]].

## Pending payments and unknown outcomes

Continue known payment work rather than creating another purchase. Return an available Checkout, invoice, or authentication action; otherwise report pending work or failure.

`subscribe` evaluates current billing state and known pending work for the Customer and affected scope. A known selection keeps its exact version and resolved timing.

Confirm [[storage#Jazz transaction acceptance|storage acceptance]] of the captured selection and required [[stripe#Operation identity and correlation|local provider identity]] before dispatch. If acceptance is uncertain, do not dispatch.

Concurrent Start calls for the same Customer, Plan, and cycle share one selection. Only one caller may initiate payment, even across backend instances. Other callers continue that selection without starting another payment. Keep its [[stripe#Payment route selection|payment route]].

An authorized caller can retry preparation for the same selection until Synza accepts its payment binding. Only the caller that receives confirmation of creating that binding can initiate payment. Never transfer this permission. Uncertain acceptance grants no permission.

Authorize each call under [[billingApi#Customer resolution]] and reauthorize navigation before returning it under [[billingApi#Return destinations]]. A stale submission after an assignment ends can become a new purchase: calls do not promise historical replay.

Synza verifies required local and provider facts through commands or webhooks. Customer summaries omit unresolved targets. Before authorizing another purchase after an uncertain outcome, an authorized host operator must:

1. Inspect the original Customer, selection, captured terms, and known payment links through [[authorization#Native data access|server-side access]].
2. Match the Stripe resources under [[stripe#Operation identity and correlation]]. Check payment and target application separately.
3. Use an authorized command or [[webhook#Duplicates, ordering, and retries|webhook redelivery]] to apply verified facts. If the outcome is still unknown, leave the selection open. Missing evidence does not authorize a new payment.

An unactivated selection can close after verified expiry or cancellation of its known Checkout or provider change. A confirmed scheduled selection can also close through [[subscription#Resume]] or [[subscription#Replace a scheduled change]], after verified clearance.

Before failure-based closure, check activation eligibility. Close for failure only after verifying terminal failure of the exact payment path. Retryable payment failures, unavailable verification, timeouts, and interruption leave the selection open.

Retain known links and late paid results for financial inspection and operator correction. Closure proves neither remote rollback nor nonpayment. Late results cannot activate closed selections or reopen them automatically.

Before accepting lifecycle changes, recheck the Customer, current selection, source, target, and successor. Late results must not clear a later End, restore a replaced assignment, overwrite a successor, or repeat grants.

Completed [[customer#Delete a Customer|Customer deletion]] needs no prior selection closure. Late work cannot affect a later native Customer with the same public ID.

| Scenario                                                                                       | Required observation                                                                                     |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Local selection acceptance is uncertain                                                        | Send no provider request.                                                                                |
| A retryable payment failure is followed by qualifying payment, with no closure or supersession | Preserve the selection and accept activation once.                                                       |
| Payment arrives after selection closure                                                        | Retain attribution for financial inspection and correction; do not reopen or grant access automatically. |

## Subscription results

Subscription results describe the accepted local outcome or available continuation, not a raw Stripe Subscription or proof of access.

| Field or status        | Meaning                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `accepted`             | The requested local decision and required provider verification were accepted. A same-Plan, same-cycle no-op grants nothing. |
| `scheduled`            | Confirmed future selection or period-end cancellation. No target activates early.                                             |
| `interaction_required` | Continue the original payment through `paymentUrl`, `invoice.hostedUrl`, or a usable `requiredAction`. |
| `pending`              | Known unfinished work without an immediate customer interaction.                                                             |
| `paymentUrl`           | Checkout navigation URL, or null.                                                                                            |
| `requiredAction`       | Optional nullable authentication action. See [[billingApi#Shared representations]]. |
| `invoice`              | Optional interaction summary with currency, nullable hosted URL and provider status, provider invoice ID, and total amount.  |

`invoice.totalAmount` is a JSON-compatible safe-integer number in currency minor units on every surface. Reject unsafe conversion; do not round or clamp. Full local Invoice reads use native `bigint` under [[invoice#Invoice summaries]].

Null navigation or action fields do not prove acceptance. A required interaction without usable continuation is a failure, not ordinary pending. Provider URLs can expire or become unpayable. Hosted confirmation needs no Stripe.js integration or client secret.

Known local acceptance remains accepted if later provider work fails. Payment, activation, resolved timing, and consent still follow their owning rules above.

## Change currency

End the conflicting subscription, verify its termination, then Start in the other currency. A period-end cancellation request is insufficient.

Refuse unrelated currency conflicts across Groups and add-ons; do not cancel those subscriptions automatically. [[stripe#Currency changes]] defines provider checks and optional payment-method preparation.

Concurrent Starts in different currencies must not block each other before either has a payment binding. Accept at most one currency for pending payment work on the same Stripe Customer.

There can be a service gap. Failed target payment does not restore the canceled source. No automatic FX credit is provided.
