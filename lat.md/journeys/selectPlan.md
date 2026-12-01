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

Plan selection supports different allowance promises through the target version's [[allowances#Replacement policies|replacement policy]], independently of the provider's monetary treatment.

- Increase a current-period allowance while retaining its schedule and prior base consumption, rather than issuing a full replacement grant.
- Begin a new allowance period with a full target allocation after verified acceptance. Fresh policy does not select financial treatment; immediate upgrades follow [[subscriptions#Immediate upgrade charges|the charging rule]].
- Make the selected policy's allowance, consumption, and schedule effects explicit before the Customer commits to the change. This requires predictable terms, not a simulation service or a fixed preview API.

These scenarios establish required outcomes, not implemented journeys or provider capabilities. [[subscriptions#Accepted access|Subscriptions]] owns verified acceptance and the effective activation instant.

## Execution flow

Resolve an existing Customer or perform automatic HTTP setup under [[billingApi#Server-only Customer methods|the entry-point contract]]. This partial flow does not define a complete payment-acceptance contract.

HTTP selection uses [[setupCustomer|Customer setup]] after trusted identification. A direct server request requires an existing local Customer; the host can explicitly upsert before selection without a mandatory separate setup transaction.

Use [[catalog#Purchase version selection|Catalog]] for new-purchase targets and [[subscriptions#Plan selection|Subscriptions]] for existing-assignment selection.

Resolve retained request identity, then [[subscriptions#Purchase occupancy|logical-Plan occupancy]]. Same-Plan selection preserves the assignment, version, and currency; it resumes pending cancellation or scheduled Plan replacement, otherwise no-ops. It does not purchase another copy.

Follow [[purchases#Reentry and replay|purchase reentry]] before choosing a new source or target. Apply [[billingApi#Return destinations|destination approval]] before effects, Checkout resend, or Checkout continuation.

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

Use [[subscriptions#Conflicting and future changes|the future-intent policy]] for upgrades and [[subscriptions#Same-Plan resume|the resume policy]] for current-Plan selection.

For that upgrade with future work: authorize → accept first verified source preparation → release the future schedule and clear cancellation → confirm clearance → submit the payment-gated upgrade → verify and accept replacement. Do not require a separate host resume call. Reconcile unknown results before advancing. Cross-currency replacement rejects conflicting future work; it does not use this cleanup path.

If upgrade payment fails after clearance, the old Plan remains and renews normally. Do not restore the former future change automatically. Explain this consequence to the Customer. A pending ordinary same-currency upgrade blocks different-Plan changes; retries continue that operation and return its current result.

To change a scheduled target, verify the replacement future intent under the conflict rules before accepting it.

For same-Plan resume: accept required source preparation → request withdrawal of the relevant future intent → confirm the result → accept resume under the linked policy. Reconcile missing, conflicting, or unknown evidence. [[stripe#Subscription operations#Same-Plan resume|Stripe]] owns provider response verification and any additional reads.

## External changes and late coverage

[[reconcileSubscription|Reconcile a subscription]] owns existing-assignment renewal, payment failure, supported external changes, and late coverage confirmation.

Follow its [[reconcileSubscription#External cancellation, reversal, and termination|external lifecycle sequence]] and [[reconcileSubscription#Late confirmation of existing coverage|late-coverage sequence]]. Purchase continuation and prospective [[selectPlan#Scheduled activation|scheduled target activation]] remain here.

## Cross-currency replacement

Follow the [[subscriptions#Cross-currency replacement|currency policy]] and [[provider#Cross-currency verification|provider evidence contract]].

Authorize and capture intent → reject conflicts → obtain Jazz acceptance of admission → accept first verified source preparation → continue/create Checkout for a new Stripe Subscription → verify target payment and terms → schedule and confirm source period-end cancellation → recheck operation, source authority, and target eligibility → accept replacement in Jazz → return outcome.

Select a different logical Plan through `subscribe`; Synza detects the currency change. Same-Plan currency migration is unsupported. Follow [[purchases#Reentry and replay|the shared retry contract]]: resolve the retained binding before choosing a source or target, reject a changed requested Plan, and continue or replay the existing operation without creating another Checkout. A new key does not bypass unresolved conflicts.

Confirm source period-end cancellation before local replacement; do not wait for termination. [[subscriptions#Cross-currency replacement|The currency policy]] owns overlap and compensation.

If acceptance is uncertain, reconcile whether it already succeeded before advancing. Never repeat activation or provider work because the response was lost.

## Scheduled activation

A Customer's scheduled selection can need later confirmation. Verify the target facts, accept its activation under the subscription rules, then apply its allowance terms.

First establish whether activation was already accepted. Reuse an accepted effective instant; do not treat delayed accounting or another notification as a new activation. Otherwise, verify the target terms and required payment through the dedicated integration before accepting activation.

If verification is unavailable or required payment failed, apply [[subscriptions#Scheduled activation without grace|no-grace access]]. A schedule alone grants nothing. On acceptance, apply the target replacement policy and accept related local changes together under [[architecture|Architecture]].

The case labels below match [[subscriptions#Scheduled activation|Subscriptions]]. They specify outcomes, not provider status mappings or implemented recovery mechanisms.

### Verified activation accepted before the scheduled boundary

Verified acceptance before the boundary does not let the target start early.

**Request:** Change from Team at USD 50/month to Pro at USD 20/month at the current paid period's end.

**Example flow:**
- Team's verified period is June 10–July 10.
- The Customer requests Pro on June 20; Pro is scheduled for July 10.
- Assume the integration supplies sufficient evidence for July 10 activation, including required payment, and Synza accepts that activation on July 8.
- Pro grants no access before July 10.

**Result:** Pro becomes effective on July 10, not July 8. Apply its configured replacement policy at that effective instant.

### Verified activation accepted at or after the scheduled boundary

Newly accepted late activation starts when Synza accepts it, not at a historical provider billing date.

**Request:** Complete the scheduled Team-to-Pro change after its confirmation arrives late.

**Example flow:**
- Team's verified period ends July 10; Pro is scheduled for July 10.
- The illustrated Feature resets monthly on the 10th, independently of billing.
- On July 10, Pro remains unverified and no further Team coverage is verified. No grace applies.
- Synza first verifies and accepts Pro activation on July 12. A provider billing-period start of July 10 does not backdate this acceptance.

**Result:** Pro becomes effective July 12. The preactivation gap receives no automatic target allocation or compensation.
- With Fresh, grant the full target allowance once on July 12; its next monthly allocation is August 12.
- With Continue, apply the current inherited July 10–August 10 period, retaining its scoped consumption. Its next allocation remains August 10. This does not grant Pro access for July 10 or July 11.

Earlier target periods that ended before July 12 receive no grants. Existing accepted reports remain unchanged. These are consequences of [[allowances#Replacement policies|replacement policy]], not renewal choices.

### Activation already accepted

Delayed maintenance preserves an accepted effective instant and applies due work without repeating activation.

**Request:** Reconcile Pro activation that Synza already accepted effective July 10.

**Example flow:**
- Pro activation is validly accepted effective July 10.
- Some allowance maintenance runs on July 12, or another delivery requests reconciliation then.
- Synza recognizes the existing acceptance and retains July 10.
- Apply due accounting under the assigned terms and the existing eligible-period rules.

**Result:** July 10 remains the effective activation instant. Do not grant a second initial allocation or move a Fresh anchor to July 12. Existing [[allowances#Renewal boundaries|renewal catch-up]] and accepted report outcomes remain unchanged.
