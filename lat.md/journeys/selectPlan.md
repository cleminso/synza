# Select a Plan

These examples apply [[subscription#Subscription command decisions]] to one Customer. Go and Go Plus share a Group. Both have monthly and yearly prices. Go Plus costs more per month.

## Contents

Each row is independent unless it names an earlier outcome.

- [Selection flow](#selection-flow)
- [Commitments through interruption](#commitments-through-interruption)
- [Start and Change scenarios](#start-and-change-scenarios)
- [Cancellation scenarios](#cancellation-scenarios)
- [Resume scenarios](#resume-scenarios)
- [Renewal and payment failure scenarios](#renewal-and-payment-failure-scenarios)
- [Failure and continuation](#failure-and-continuation)

## Selection flow

Use [[billingApi#Client commands]] or the trusted server commands. The host explains charges, renewal and allowance changes before consent. [[authorization#Host boundary]] applies even when two commands have the same commercial effect.

| Current agreement | Request | Result |
| --- | --- | --- |
| New Customer with a Free default | Start Go through HTTP, then abandon Checkout | Keep initial Free access. Go never activated. |
| New Customer, Free not marked as default | Create the Customer, then explicitly select Free | No initial assignment in that Group. Activate Free on selection. |
| None, card saved but no Customer default | Start a paid Plan | Use Checkout. Do not infer a default from the saved card. |
| Monthly Go, End confirmed | Select monthly Go again | Conflict. End remains. |
| Monthly Go, End confirmed | Select monthly Go Plus | Conflict. Explicitly Resume before requesting the upgrade. |
| Monthly Go Plus, yearly Go scheduled | Select monthly Go | Replace the target. Keep one scheduled Change. |
| Monthly Go, no End | Caller may subscribe but may not cancel. Select Free. | Forbidden. No change. |
| Monthly Go, yearly Go scheduled | Select monthly Go | Conflict. Use `resume` to withdraw the switch. |
| Monthly Go, Schedule-controlled End | Select yearly Go | Replace End. Authorize `subscribe` and `resume`; do not execute a separate Resume. |
| Monthly Go, Subscription-controlled End | Select yearly Go | Conflict. Require explicit Resume before scheduling. |

## Commitments through interruption

Compare a direct replacement with an independent Resume under [[authorization#Host boundary]]. Only the second sequence deliberately restores ordinary renewal before the next request.

```text
Monthly Go Plus → monthly Go scheduled → request yearly Go
  → Edit the owned Schedule directly
    ├─ Confirmed → yearly Go replaces monthly Go
    ├─ Definitive refusal → monthly Go remains scheduled
    └─ Unknown → keep the last confirmed intent; verify the edit

Monthly Go → End confirmed → Customer explicitly resumes Go
  → Renewal restored → Customer requests immediate Go Plus
    └─ Definitive refusal → Go can renew without Go Plus
```

The same distinction protects a Customer who agrees to renew only on different terms. Replacing Schedule-controlled End directly avoids an intermediate renewal on the old terms. A separate Resume would not preserve that condition.

```text
Go Plus recovering → schedule Go → Stripe applies Go
  → Still recovering → retain applied target; do not grant Go
  → Verify eligibility and applied terms before cutoff → activate Go Fresh once

Go → Go Plus awaiting payment → independently confirm End
  ├─ Upgrade applies and qualifies → verify resulting cutoff; preserve End
  ├─ Upgrade expires → verify source renewal and cutoff separately
  └─ Uncertain → preserve the obligation; enforce any accepted cutoff

Go → select Free version 2 → confirm End → publish Free version 3
  → Cutoff → stop paid access
  → Verified termination → activate Free version 2 once
```

The pending Upgrade example assumes Subscription control. With an attached Schedule, [[stripe#Subscription operations]] can prevent cancellation. A refused request is not a confirmed End.

## Start and Change scenarios

Compare [[subscription#Change a Plan#Change timing]] with [[subscription#Change a Plan#Replacement allowances]]. A new billing cycle need not grant new units.

| Agreement and request | Access and allowances | Financial consequence |
| --- | --- | --- |
| Free → Go via Checkout; browser returns without verified payment | Keep Free. No Go units. | Continue the original payment. |
| Monthly Go → monthly Go Plus, applied and paid | Replace Go. Grant Fresh Go Plus units. | Apply [[subscription#Change a Plan#Change charging]]. |
| Monthly Go → monthly Go Plus, payment pending | Keep eligible Go and its balances. | Continue the original payment. |
| Provider cannot protect Go on upgrade payment failure | Refuse. Do not schedule instead. | No charge. |
| Yearly Go → monthly Go Plus | Keep Go until verified replacement. | Bill the new cycle at the agreed boundary. |
| Active monthly Go with an unpaid source Invoice → higher-priced monthly Go Plus | Permit the upgrade. Grant Go Plus only on verified activation. | Apply the same charging rule and ordinary debt treatment. |
| `past_due` Go Plus → cheaper Go at period end | Allow scheduling. Preserve existing eligibility. Do not activate Go while `past_due`. | No immediate adjustment. Collection continues. |
| `past_due` monthly Go → higher-priced monthly Go Plus | Refuse the upgrade. Do not schedule it. | No new charge. |
| Go becomes `past_due` during an authorized upgrade | Continue the original payment. Refuse a new immediate upgrade. | Do not create another obligation. |
| Monthly Go → yearly Go | Schedule the cycle switch. | No immediate charge. |
| Scheduled yearly Go takes effect with 19 units left, no reset due | Keep 19 units and the next reset. | Bill yearly. Record one cycle application. |
| Scheduled Go Plus boundary passes; verification unavailable | Eligible Go with 20 units and no cutoff can spend one. Leave 19. | Do not infer payment from the boundary. |

## Cancellation scenarios

Apply [[subscription#Cancel and move to Free]]. A request does not establish a cutoff.

| Situation | Outcome |
| --- | --- |
| Yearly Go Plus scheduled; Customer selects Free from monthly Go | Replace the paid switch with End and a scheduled Free entry at the verified cutoff. |
| Upgrade requires authentication; Customer cancels | Return `scheduled` for verified End. Disclose outstanding payment and the moving cutoff under [[authorization#Host boundary]]. |
| Canceled pending upgrade applies | Preserve End at the resulting agreement's verified cutoff, not the source's old cutoff. |
| Customer selects Free while an upgrade needs payment | `CONFLICT`. Do not start a competing selection. |
| Cutoff passes without verified termination | Stop Go access. Do not grant Free yet. |
| Go → `cancel`; Free has no default flag | End Go at verified termination. Grant nothing. |
| Go → `cancel`; Free has `default: true` | Activate the eligible default at verified termination. |
| Go → select Free without a default flag | Schedule the selected version. Activate it at verified termination even if the catalog changes. |
| Termination confirmed again after Free consumption | Preserve remaining Free units. Do not repeat activity. |

## Resume scenarios

Use [[subscription#Resume]] on the assigned Plan.

| Situation | Outcome |
| --- | --- |
| Customer explicitly resumes Go, then the Go Plus upgrade fails | Go can renew. No Go Plus units. |
| Yearly Go Plus scheduled. Customer resumes monthly Go. | Withdraw the switch. Keep Go and its balance. |
| Free scheduled. Customer resumes Go. | Clear End and the Free selection. Keep Go and its balance. |
| End cleared after access stopped; assigned terms unverified | Report clearance. Keep access blocked until restoration qualifies. |
| Go already ended | `NOT_FOUND`. No new purchase. |

## Renewal and payment failure scenarios

Apply [[subscription#Renewal and payment failure]] independently of any target.

| Evidence | Outcome |
| --- | --- |
| Renewal invoice open; no restriction | Continue eligible access and normal resets. |
| Go becomes ineligible while Go Plus payment is uncertain | Restrict Go. Grant no Go Plus access. |
| Eligible Go restored after a missed reset | Use the current allowance period. Do not accumulate missed grants. |

## Failure and continuation

Apply [[subscription#Pending payments and unknown outcomes]]. See [[stripe#Operation identity and correlation]] for Stripe evidence.

```text
Reserve Start → send request → lose response
  → Use retained links or authenticated event references
  → If needed, follow provider relationships or search for the original resource
    ├─ Sufficient evidence → verify terms, payment and eligibility → accept once
    └─ Insufficient evidence → OUTCOME_UNKNOWN → keep conflicting work blocked
```

| Observation | Outcome |
| --- | --- |
| Two backends request monthly Go with different payment preferences | One financial obligation. Continue the authorized purchase. |
| Direct response lost; default card removed | Reconcile the direct payment. Do not switch to Checkout. |
| Checkout response lost; a card becomes available | Continue the original Session if verified. Otherwise report uncertainty. No independent card charge. |
| Invoice paid; upgrade not applied | Keep eligible Go; return `pending`. Fresh Go Plus units wait for activation, not the billing anchor. |
| Reported upgrade expiration passes; closure unverified | Keep the obligation unresolved. Do not start a competing purchase. |
| Provider confirms rejection without any possible obligation | Permit a corrected purchase. |
| Notification activates Go Plus before the command returns; Customer spends 10 of 100 units | Keep 90 units. No second replacement or activity. |
