# Select a plan

Plan selection uses a resolved Customer, agreed selection rules, and verified provider facts. [[subscriptions|Subscriptions]] owns assignment and transition outcomes.

## Table of contents

Read the actor's goal and completion conditions before following selection and later activation.

- [Goal and completion](#goal-and-completion)
- [Supported scenarios](#supported-scenarios)
- [Execution flow](#execution-flow)
- [Future changes and resume](#future-changes-and-resume)
- [External changes and late coverage](#external-changes-and-late-coverage)
- [Cross-currency replacement](#cross-currency-replacement)
- [Scheduled activation](#scheduled-activation)

## Goal and completion

An authorized host acts for a Customer to select or resume the intended Plan.

- **Trigger:** the Customer requests a Plan selection through the client, or trusted host code requests it directly.
- **Prerequisites:** trusted Customer resolution and action authorization. HTTP can perform automatic setup; direct server calls require an existing Customer under [[billingApi#Server-only Customer methods|the entry-point contract]].
- **Completion:** return the [[billingApi#Billing interaction results|interaction result]] or an explicit failure. A result can describe accepted activation, scheduling, required payment interaction, or known pending work. Resume and no-op retain the existing assignment.

Request completion is not always target activation. Navigation, pending work, and accepted scheduling grant no target access by themselves. [[subscriptions#Accepted access|Subscriptions]] owns the activation gate.

## Supported scenarios

Plan replacement uses [[allowances#Replacement policies|Fresh accounting]], independently of the provider's monetary treatment.

- Begin a new allowance period with a full target allocation once after verified activation. Immediate upgrades follow [[subscriptions#Immediate upgrade charges|the separate charging rule]].
- Same-Plan resume and current-assignment coverage restoration retain existing accounting; they are not replacements.
- Make the allowance and schedule effects explicit before the Customer commits to the change. This requires predictable terms, not a simulation service or a fixed preview API.

These scenarios establish required outcomes, not implemented journeys or provider capabilities. [[subscriptions#Accepted access|Subscriptions]] owns verified acceptance and the effective activation instant.

## Execution flow

Resolve an existing Customer or perform automatic HTTP setup under [[billingApi#Server-only Customer methods|the entry-point contract]]. This partial flow does not define a complete payment-acceptance contract.

HTTP selection uses [[setupCustomer|Customer setup]] after trusted identification. A direct server request requires an existing local Customer; the host can explicitly upsert before selection without a mandatory separate setup transaction.

Use [[catalog#Purchase version selection|Catalog]] for new-purchase targets and [[subscriptions#Plan selection|Subscriptions]] for existing-assignment selection.

Resolve retained request identity, then [[subscriptions#Purchase occupancy|logical-Plan occupancy]]. Same-Plan selection preserves the assignment, version, and currency; it resumes pending cancellation or scheduled Plan replacement, otherwise no-ops. It does not purchase another copy.

Follow [[purchases#Reentry and replay|purchase reentry]] before choosing a new source or target. Validate the integration's initiation destinations before admission; authorize supplied destinations under [[billingApi#Return destinations]]. Scheduling, resume, and Free selection need none.

For a different grouped target, Synza resolves the source from the Customer and target Group; the host supplies no source assignment. Different ungrouped Plans can coexist, but occupied Plans cannot be purchased again.

```text
Request
  → Authorize
  → Evaluate selection
  → Select and capture target for a new purchase
  → Obtain Jazz acceptance of admission and captured intent
  → Verify and accept source preparation before any provider mutation
  → Perform provider work, if needed
  → Accept local changes
  → Return outcome
```

Return the [[billingApi#Billing interaction results|agreed interaction result]] needed by the host or client to continue provider work. A navigation URL, provider object, or required payment action does not by itself establish target access. [[purchases#Reentry and replay|Purchases]] owns retries. Resolve the retained key binding before selecting a new source or target; a retry must not create another purchase.

## Future changes and resume

Use [[subscriptions#Conflicting and future changes|the future-intent policy]] before changing an existing schedule or cancellation. Higher amounts in the same currency use immediate payment-gated upgrades, regardless of interval. Captured `periodEnd` targets remain scheduled.

To replace one paid scheduled target with another: authorize → capture the new purchase and original boundary → update and verify the same provider schedule → atomically replace the source's confirmed future-purchase pointer. Keep pending replacement separate. Scheduling creates no target assignment or access.

To change between cancellation, including a Free target, and a paid schedule, use one selection call:

1. Authorize and capture the selected target under one stable request key.
2. Accept required source preparation and the original boundary.
3. Clear cancellation for a paid schedule, or release the paid schedule for a Free target.
4. Verify cleanup, then establish and verify the new schedule or period-end cancellation.
5. Accept the related local intent atomically. Unknown cleanup blocks dependent work.

For an eligible immediate upgrade: authorize → accept source preparation → release the future schedule and clear cancellation → confirm clearance → submit the payment-gated upgrade → verify payment and applied terms → accept replacement. No separate host resume is required.

Apply [[subscriptions#Immediate upgrade charges|the charging rule]] for matching or differing intervals. Verify the exact intended invoice's paid outcome and applied target terms before access. [[stripe#Payment coverage evidence|Stripe evidence]] owns the new target period; Fresh allowance clocks use accepted activation and the independent reset interval.

Explain before consent that confirmed cleanup remains cleared if upgrade payment fails. The source renews normally; do not restore former intent automatically. An old key replays its old result, even after its scheduled target was cleared.

For same-Plan resume: accept required source preparation → withdraw the relevant future intent → verify the result → accept resume. Clear the confirmed future-purchase pointer. Preserve the source assignment, allowances, and clocks; no early activation or source restoration is needed.

[[stripe#Subscription operations#Same-Plan resume|Stripe]] owns response verification and additional reads. [[stripeExecution#Operator reconciliation|Operator reconciliation]] owns evidence-based handling when safe automatic continuation is unavailable.

## External changes and late coverage

[[reconcileSubscription|Reconcile a subscription]] owns existing-assignment renewal, payment failure, supported external changes, and late coverage confirmation.

Follow its [[reconcileSubscription#External cancellation, reversal, and termination|external lifecycle sequence]] and [[reconcileSubscription#Late confirmation of existing coverage|late-coverage sequence]]. Purchase continuation and prospective [[selectPlan#Scheduled activation|scheduled target activation]] remain here.

## Cross-currency replacement

Follow the [[subscriptions#Cross-currency replacement|currency policy]] and [[provider#Cross-currency verification|provider evidence contract]].

Authorize and capture intent → reject conflicts → obtain Jazz acceptance of admission → accept source preparation → continue or create target Checkout → verify target payment and terms → schedule and confirm source period-end cancellation → recheck operation, source authority, and target eligibility → accept local replacement → return outcome.

Select a different logical Plan through `subscribe`; Synza detects the currency change. Same-Plan currency migration is unsupported. Reentry resolves retained capture before choosing a source or target and does not create another Checkout. No second host call is required after payment.

Confirm source period-end cancellation before local replacement; do not wait for termination. Unknown cancellation blocks activation. Paid periods can overlap without automatic FX credit, refund, or compensation. The linked currency policy owns these consequences.

If acceptance is uncertain, reconcile whether it already succeeded. Do not repeat activation or provider work because the response was lost. [[stripeExecution#Operator reconciliation|Operator reconciliation]] applies when normal continuation cannot establish a safe result.

## Scheduled activation

A Customer's scheduled selection can need later confirmation. Verify the target facts, accept its activation under the subscription rules, then apply its allowance terms.

First establish whether activation was already accepted. Reuse its effective instant without repeating accounting. Otherwise, wait until the purchase's boundary, then verify current target terms and required payment or Free-target cancellation evidence before accepting activation.

If verification is unavailable or required payment failed, apply [[subscriptions#Scheduled activation without grace|no-grace access]]. A schedule alone grants nothing. On acceptance, apply Fresh accounting and accept related local changes together under [[architecture|Architecture]].

The case labels below match [[subscriptions#Scheduled activation|Subscriptions]]. They specify outcomes, not provider status mappings or implemented recovery mechanisms.

### Before the scheduled boundary

Activation acceptance before the boundary is not permitted. Confirmed scheduling grants no target service.

**Request:** Change from Team at USD 50/month to Pro at USD 20/month at the current paid period's end.

**Example flow:**
- Team's verified period is June 10–July 10.
- The Customer requests Pro on June 20; Pro is scheduled for July 10.
- Provider evidence before July 10 confirms future intent only.
- Retain Pro's version and boundary on the purchase. Create no Pro assignment or allocation.
- At or after July 10, verify current activation evidence and pending replacement state.

**Result:** Pro starts only when activation is accepted at or after July 10. Source end, target assignment, Fresh accounting, and activation outcome share that acceptance.

If replacement of this future intent crosses the boundary unresolved, quarantine affected target activation. Use only independently verified source coverage, with no grace. Unrelated add-ons remain usable.

### Verified activation accepted at or after the scheduled boundary

Newly accepted late activation starts when Synza accepts it, not at a historical provider billing date.

**Request:** Complete the scheduled Team-to-Pro change after its confirmation arrives late.

**Example flow:**
- Team's verified period ends July 10; Pro is scheduled for July 10.
- The illustrated Feature resets monthly on the 10th, independently of billing.
- On July 10, Pro remains unverified and no further Team coverage is verified. No grace applies.
- Synza first verifies and accepts Pro activation on July 12. A provider billing-period start of July 10 does not backdate this acceptance.

**Result:** Pro becomes effective July 12. Grant the full target allowance once on July 12; its next monthly allocation is August 12. The preactivation gap receives no automatic target allocation or compensation.

Earlier target periods that ended before July 12 receive no grants. Existing accepted reports remain unchanged. These are consequences of [[allowances#Replacement policies|Fresh replacement]], not renewal choices.

### Activation already accepted

Delayed maintenance preserves an accepted effective instant and applies due work without repeating activation.

**Request:** Reconcile Pro activation that Synza already accepted effective July 10.

**Example flow:**
- Pro activation is validly accepted effective July 10.
- Some allowance maintenance runs on July 12, or another delivery requests reconciliation then.
- Synza recognizes the existing acceptance and retains July 10.
- Apply due accounting under the assigned terms and the existing eligible-period rules.

**Result:** July 10 remains the effective activation instant. Do not grant a second initial allocation or move a Fresh anchor to July 12. Existing [[allowances#Renewal boundaries|renewal catch-up]] and accepted report outcomes remain unchanged.
