# Select a Plan

These examples apply [[subscription#Subscription command decisions]] to one Customer. Go and Go Plus share a Group. Both have monthly and yearly prices. Go Plus costs more per month.

## Contents

Each row is independent unless it names an earlier outcome.

- [Selection flow](#selection-flow)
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
| None, card saved but no Customer default | Start a paid Plan | Use Checkout. Do not infer a default from the saved card. |
| Monthly Go, End confirmed | Select monthly Go again | Conflict. End remains. |
| Monthly Go, End confirmed | Select Go Plus | Refuse if failure could renew Go without consent. |
| Monthly Go, no End | Caller may subscribe but may not cancel. Select Free. | Forbidden. No change. |
| Monthly Go, yearly Go scheduled | Select monthly Go | Conflict. Use `resume` to withdraw the switch. |

## Start and Change scenarios

Compare [[subscription#Change a Plan#Change timing]] with [[subscription#Change a Plan#Replacement allowances]]. A new billing cycle need not grant new units.

| Agreement and request | Access and allowances | Financial consequence |
| --- | --- | --- |
| Free → Go via Checkout; browser returns without verified payment | Keep Free. No Go units. | Continue the original payment. |
| Monthly Go → monthly Go Plus, applied and paid | Replace Go. Grant full Go Plus units. | Invoice the prorated adjustment. |
| Yearly Go → monthly Go Plus, timing omitted | Keep Go until verified replacement. | Bill the new cycle at the agreed boundary. |
| Monthly Go → yearly Go Plus, explicit immediate Change supported and paid | Replace Go now. | Credit unused service and bill the new cycle. |
| Monthly Go → yearly Go, explicit immediate | Refuse. Keep Go. | No charge. |
| Scheduled yearly Go takes effect with 19 units left, no reset due | Keep 19 units and the next reset. | Bill yearly. Record one cycle application. |
| Scheduled Go Plus boundary passes; verification unavailable | Eligible Go with 20 units and no cutoff can spend one. Leave 19. | Do not infer payment from the boundary. |

## Cancellation scenarios

Apply [[subscription#Cancel and move to Free]]. A request does not establish a cutoff.

| Situation | Outcome |
| --- | --- |
| Go Plus scheduled; Customer cancels Go | Confirm End only when the future switch no longer applies and the cutoff is verified. |
| Upgrade requires authentication; Customer cancels | Permit the request. If renewal stops, distinguish that result from the outstanding payment. |
| Customer selected Free; cutoff passes without verified termination | Stop Go access. Do not grant Free yet. |
| Termination confirmed again after Free consumption | Preserve remaining Free units. Do not repeat activity. |

## Resume scenarios

Use [[subscription#Resume]] on the assigned Plan.

| Situation | Outcome |
| --- | --- |
| Customer explicitly resumes Go, then the Go Plus upgrade fails | Go can renew. No Go Plus units. |
| Customer requests replacement without Resume. Unexpected clearance succeeds but replacement fails. | Report that cancellation was removed, Go can renew and the upgrade failed. Do not imply rollback. |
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

| Observation | Outcome |
| --- | --- |
| Two backends request monthly Go with different payment preferences | One financial obligation. Continue the authorized purchase. |
| Direct response lost; default card removed | Reconcile the direct payment. Do not switch to Checkout. |
| Checkout response lost; a card becomes available | Locate the original Session. No independent card charge. |
| Invoice paid; upgrade not applied | Keep eligible Go. Return `pending` if no action is needed. |
| Provider confirms rejection without any possible obligation | Permit a corrected purchase. |
| Notification activates Go Plus before the command returns; Customer spends 10 of 100 units | Keep 90 units. No second replacement or activity. |
