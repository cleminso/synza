# Subscriptions

Each local Subscription identifies a Customer's assignment to one exact Plan version, not a continuous provider billing relationship.

## Table of contents

Read assignment identity and selection rules, then follow scheduled activation and no-grace access.

- [Actions](#actions)
- [Assignment identity](#assignment-identity)
- [Plan selection](#plan-selection)
- [Purchase occupancy](#purchase-occupancy)
- [Conflicting and future changes](#conflicting-and-future-changes)
- [Same-Plan resume](#same-plan-resume)
- [External changes](#external-changes)
- [External schedule closure](#external-schedule-closure)
- [Immediate upgrade charges](#immediate-upgrade-charges)
- [Cross-currency replacement](#cross-currency-replacement)
- [Plan selection examples](#plan-selection-examples)
- [Accepted access](#accepted-access)
- [Qualifying settlement](#qualifying-settlement)
- [Scheduled activation](#scheduled-activation)
- [Scheduled activation without grace](#scheduled-activation-without-grace)
- [Late confirmation of existing coverage](#late-confirmation-of-existing-coverage)
- [Prospective coverage restoration](#prospective-coverage-restoration)
- [Related work](#related-work)

## Actions

These are agreed actions, not a claim of verified runtime support. Retained attempts follow captured intent and evidence-based reconciliation.

| Action | Business result | Owning contract |
| --- | --- | --- |
| Select a Plan | Keep, replace, or schedule an assignment under the selection rules. | [[subscriptions#Plan selection]] |
| Resume the current Plan | Clear verified future intent without replacing the assignment or resetting allowances. | [[subscriptions#Same-Plan resume]] |
| Schedule a target | Retain future intent without granting target access. | [[subscriptions#Scheduled activation]] |
| Accept activation or replacement | Apply verified eligibility and related allowance effects together. | [[subscriptions#Accepted access]] |
| Replace across currencies | Require target payment and confirmed source period-end cancellation before replacement. | [[subscriptions#Cross-currency replacement]] |
| Reconcile existing coverage | Extend continuous coverage or restore current paid access without reconstructing an unverified interval. | [[subscriptions#Late confirmation of existing coverage]], [[subscriptions#Prospective coverage restoration]], [[reconcileSubscription]] |
| Accept external cancellation, reversal, or termination | Apply supported coverage changes without importing external Plan replacements. | [[subscriptions#External changes]] |
| Retire an unactivated scheduled target | Release occupancy only with sufficient terminal evidence. | [[subscriptions#External schedule closure]] |

## Assignment identity

Local and provider subscription identities have different lifecycles.

- An immediate plan replacement ends the old assignment and creates a new local Subscription identity.
- A scheduled change retains its target in the purchase. Create the target assignment only when activation is accepted at or after the boundary.
- The provider Subscription ID can remain unchanged across local replacements.
- Keeping the same assignment or renewing it does not, by itself, require a new local identity.

[[catalog#Version publication|Catalog publication]] does not migrate existing assignments.

## Plan selection

Resolve same-Plan occupancy before replacement source selection. Grouped selection can replace within the target Group. Different ungrouped Plans are independent purchases.

For a grouped target without same-Plan occupancy, Synza finds the source automatically from the Customer and target Group. The host does not supply a source assignment parameter. The replacement rows below govern selection within that Group.

[[purchases#Reentry and replay|Purchase reentry]] precedes new source or target selection. Timing remains separate from allowance replacement and monetary proration.

| Request | Accepted selection rule |
| --- | --- |
| [Same logical Plan](#same-logical-plan) | Clear pending cancellation or scheduled Plan replacement; otherwise no-op. Keep the assignment, captured version, currency, allowances, and clocks. Same-Plan currency migration is unsupported. |
| [Free to a different Free Plan](#free-to-a-different-free-plan) | Replace immediately. |
| [Free to paid](#free-to-paid) | Activate after verified target acceptance and required payment. The dedicated integration determines whether checkout or direct creation is used. |
| [Higher-priced paid Plan, same currency](#higher-priced-paid-plan-same-currency-and-billing-interval) | Replace immediately after verified acceptance and required payment, even when the billing interval differs. |
| [Lower- or equal-priced different paid Plan, same currency](#lower--or-equal-priced-different-paid-plan-same-currency-and-billing-interval) | Schedule at the current billing-period end, even when the billing interval differs. |
| [Paid to Free](#paid-to-free) | Schedule at the current billing-period end. |
| [Monthly paid Plan to yearly paid Plan, same currency](#monthly-paid-plan-to-yearly-paid-plan-same-currency) | Compare normalized amounts: higher is immediate; lower or equal is scheduled. |
| [Yearly paid Plan to monthly paid Plan, same currency](#yearly-paid-plan-to-monthly-paid-plan-same-currency) | Compare normalized amounts: higher is immediate; lower or equal is scheduled. |
| [Different paid Plan in another currency](#cross-currency-replacement) | Use a new provider subscription. Replace only after verified target payment and confirmed period-end cancellation of the source provider subscription. |

Compare normalized price amounts in the same currency without adjusting for billing interval. Do not rank monthly-equivalent amounts or benefits. A higher amount does not imply a higher allowance for every Feature.

These rules select timing for new requests. [[purchases#Identity and captured intent|Captured timing]] governs retained same-currency replacements. An accepted `periodEnd` target remains scheduled even when the new-request rule would select immediate replacement.

Equal-priced Plans can provide different benefits. The scheduled rule preserves the current Plan's terms for its paid period; Synza does not infer that the target's benefits are better. This is a Synza selection policy, not a provider requirement or a claim that both Plans are equivalent.

Same-Plan selection retains its assigned version and currency even if a newer version changes currency or Group membership. This rule also applies to ungrouped Plans. Same-Plan currency migration is unsupported.

Separately selectable monthly and yearly offers use different logical Plans in the same Group. Publishing a new interval for the same logical Plan does not migrate its existing assignments. The same-Plan rule still keeps their captured version.

At accepted replacement, apply [[allowances#Replacement policies|Fresh accounting]] once. The billing-period end is not an allowance reset boundary unless their schedules align.

Scheduling does not grant target access. At the scheduled boundary, activation still requires verified target terms and required payment. An annual billing Plan can continue to renew its allowance monthly; billing-interval selection does not itself change allowance-reset terms.

## Purchase occupancy

One Customer cannot buy independent copies of the same logical ungrouped Plan. Different add-on Plans can coexist.

Current assignments, confirmed future purchases, and unresolved purchases occupy the logical Plan across versions and Group changes. Check occupancy before target-Group source selection.

Current same-Plan reselection creates no charge, assignment, allowance, or clock reset. It follows [[subscriptions#Same-Plan resume|resume rules]] when cancellation or scheduled Plan replacement is pending. Scheduled targets and unresolved purchases block another purchase; continue their existing operation without clearing unresolved payment work.

A new or omitted key cannot bypass occupancy. Payment problems, lost access, abandonment, browser cancellation, and timeouts do not release it. Ended history does not block repurchase; unresolved work needs [[purchases#Retention and closure|verified terminal closure]]. Old keys replay their original outcome.

[[storage#Purchase admission|Storage]] owns concurrent admission before provider work. Seats, quantity, and prepaid top-ups are separate requirements, not duplicate assignments.

## Conflicting and future changes

Changing future intent does not activate a target. Unresolved provider work blocks competing changes to the affected assignment or Group.

A verified scheduled paid target can be replaced directly by another scheduled paid target in the source currency. Retain the original boundary. Confirm the provider update before replacing the source's confirmed future-purchase pointer. Do not release and recreate the provider schedule merely to replace its paid target.

Keep the pending replacement purchase separate from the confirmed future purchase. An unresolved replacement does not publish its target as confirmed intent. If it crosses the boundary unresolved, quarantine affected target activation until reconciliation establishes the permitted target. Only independently verified source coverage can provide access; unrelated add-ons remain available.

An eligible immediate paid upgrade in the same currency supersedes a future paid target or period-end cancellation, even when its interval differs. One call releases the future schedule and clears cancellation, confirming both before the payment-gated upgrade. No separate host resume is required.

Conversions between period-end cancellation, including a Free target, and a paid schedule also use one selection call. Clear cancellation before accepting the paid schedule. Release the paid schedule before accepting cancellation for Free. Retain the source boundary and confirm each prerequisite before the dependent change.

Clearing future intent is not conditional on upgrade payment. Explain this consequence before Customer consent: if payment fails after clearance, the source remains assigned and renews normally. Do not automatically restore the removed schedule or cancellation. Reconcile unknown results before advancing.

While an ordinary same-currency upgrade remains pending, reject competing Plan changes. Reentry continues its original operation. Cross-currency work keeps its separate conflict rules.

For example, Team scheduled to change to Pro can instead schedule Free at the same boundary in one call. An eligible Business upgrade removes that future change first. Failed Business payment leaves Team renewing, not Free scheduled again.

## Same-Plan resume

Selecting the current logical Plan clears its pending cancellation or scheduled Plan replacement. With nothing pending, selection is a no-op.

Retain the assignment identity, captured Plan version, allowance balances, and allowance clocks. Resume requires verified clearance of the relevant future intent. Reconcile missing, conflicting, or unknown confirmation before accepting resume.

[[stripe#Subscription operations|Stripe subscription operations]] owns provider mechanics. No resume flag or separate command is added. Preserve unresolved provider operations; same-Plan selection does not authorize clearing them.

Before the boundary, resume clears confirmed future intent without ending or restoring the source. No target assignment or activation exists to reverse. Preserve unresolved replacement work until its original execution is reconciled.

## External changes

External period-end cancellation can change an existing accepted assignment's future coverage. External Plan replacement and schedule-phase import are not supported.

Accept verified external period-end cancellation without replacing the assignment. Existing coverage continues through its verified end. Accept reversal when no conflicting scheduled work exists; keep the same assignment, version, allowances, and clocks.

Actual immediate termination ends access coverage and new allowance earning at the verified termination instant. Preserve accepted report decisions and consumption effects; unrelated Entitlements remain unchanged.

Synchronize provider status and dates, but do not promise Synza consistency after a direct external Plan edit. Do not import external Plan replacements or future schedule phases as local assignments. Continue supported activation of schedules initiated by Synza under [[subscriptions#Scheduled activation|the existing rules]]. These rules do not promise adoption of new external subscriptions.

## External schedule closure

Verified external schedule closure can retire an unactivated target only when evidence excludes target application and unresolved payment.

Accept retirement and occupancy changes atomically. Preserve purchase replay and verified source coverage. Otherwise, retain blocked intent. Schedule completion or release alone never retires an activated target; verify source termination separately.

## Immediate upgrade charges

An immediate upgrade between paid Plans in the same currency uses different charging rules for matching and differing billing intervals.

- With the same billing interval, invoice the prorated difference immediately and retain the billing anchor.
- With a different billing interval, credit unused paid source time and invoice a full new target period. Reset the billing anchor at the change.

Resolve an unpaid invoice for the prepared source period before applying either upgrade; do not credit unpaid service time. Keep that original source period and anchor frozen for credit and correlation. Local replacement requires the exact intended invoice's paid outcome and applied target terms under [[subscriptions#Qualifying settlement|qualifying settlement]].

A verified payable source invoice returns its payment continuation without clearing future intent or requesting an upgrade. Retain the admitted selection and source preparation for same-key continuation after payment. Missing or mismatched evidence remains uncertain, not a known payment refusal.

[[stripe#Payment coverage evidence|Stripe payment evidence]] owns target-period verification. The old source end does not define the new target period. A billing-anchor reset does not select allowance clocks; [[allowances#Replacement policies|Fresh accounting]] starts the target allowance at accepted activation.

[[subscriptions#Plan selection|Scheduled changes]] and [[subscriptions#Cross-currency replacement|cross-currency replacement]] keep their separate rules. Financial proration does not select allowance replacement.

## Cross-currency replacement

Selecting a different paid Plan in another currency requires a new provider subscription, including when the billing interval changes. Same-Plan selection retains its assigned version and currency.

- Use [[purchases#Identity and captured intent|captured purchase intent]] and [[purchases#Reentry and replay|reentry rules]]; retries cannot reinterpret the operation or create another purchase.
- Local replacement requires verified target terms and payment plus confirmed source cancellation for its paid-period end. Actual source termination is not a prerequisite.
- Paid periods may overlap. No automatic source refund, FX credit, or cross-currency proration applies.
- Failed or uncertain source cancellation leaves replacement pending. Target renewal charges may continue without automatic cancellation or compensation. The target grants nothing; source access follows [[subscriptions#Scheduled activation without grace|verified-coverage and no-grace rules]].
- Reject conflicting subscription changes to the affected assignment or Customer Group. Do not implicitly supersede pending or future work. Unrelated Groups, reads, checks, and reports remain available.
- Close unpaid attempts only on verified terminal evidence excluding payment or later completion. Abandonment, browser cancellation, return URLs, and timeouts are not proof. Closure permits a new authorized attempt.
- Before first activation, verify current target eligibility and payment. Activate prospectively when local activation is accepted. Accept assignment replacement, allowance effects, and outcome [[storage#Jazz transaction acceptance|atomically]]; apply [[allowances#Replacement policies|Fresh accounting]] once.
- Replay returns the accepted outcome without repeating provider work or allocations. Stale deliveries cannot restore the source or overwrite its successor.

[[selectPlan#Cross-currency replacement|The journey]] owns Checkout sequencing; [[provider#Cross-currency verification|Provider]] owns evidence. [[purchases|Purchases]] owns identity, unchanged-intent reentry, and replay retention.

## Plan selection examples

These examples cover each selection case within one Group. Plan names, prices, and dates are illustrative. They describe timing; Fresh accounting determines allowance treatment.

Paid activation examples assume target terms and required payment are verified at the stated activation instant. Failed, delayed, or uncertain scheduled activation follows the [[subscriptions#Scheduled activation without grace|no-grace access rules]]. Implement and verify the integration's evidence and recovery mappings.

### Same logical Plan

Same-Plan selection keeps the assigned version and currency, regardless of grouping. Resume preserves the assignment and allowance clocks.

See [[subscriptions#Same-Plan resume|resume acceptance]] and [[subscriptions#Purchase occupancy|purchase occupancy]]. A newer version or a different request key does not authorize a second copy.

**Request:** Select Pro again after a newer Pro version is published.

**Example flow:**
- Pro version 1 in USD is assigned for June 10–July 10.
- Pro version 2 in EUR is published on June 15.
- The Customer selects Pro on June 20; no cancellation or scheduled Plan replacement is pending.

**Result:** Pro version 1 in USD remains assigned. Selection creates no replacement or extra allowance; normal renewal and consumption still apply. Same-Plan selection cannot adopt Pro EUR.

**Request:** Select Pro while cancellation is pending.

**Example flow:**
- Pro is assigned for June 10–July 10, with cancellation pending at July 10.
- The Customer selects Pro again on June 20.
- Assume the resume is verified and accepted on June 20.

**Result:** The pending cancellation is cleared under [[subscriptions#Same-Plan resume|resume acceptance]]. The same Pro assignment and version remain; resume does not grant new allowances or restart schedules.

### Free to a different Free Plan

Two different Free Plans can replace each other without waiting for a paid billing period to end.

**Request:** Change from Free to Community Free.

**Example flow:**
- The Customer holds the Free Plan.
- The Customer requests Community Free on June 20.
- Synza accepts the replacement on June 20; no provider payment is required.

**Result:** Community Free becomes current on June 20 with one Fresh allocation under each metered inclusion's terms.

### Free to paid

A paid target grants no access until its terms and required payment are verified.

**Request:** Change from Free to Pro at USD 20/month.

**Example flow:**
- The Customer holds Free and requests Pro on June 20.
- The integration returns a checkout URL; returning that URL grants no Pro access.
- Assume required evidence is verified and Pro activation is accepted on June 21.

**Result:** Pro becomes current on June 21, not when the checkout URL was returned. An integration can instead use direct creation when its acceptance requirements are satisfied. [[stripe#Subscription operations|Stripe subscription operations]] owns that selection.

### Higher-priced paid Plan, same currency and billing interval

A higher price in the same currency and billing interval permits replacement without waiting for the current paid period to end.

**Request:** Change from Pro at USD 20/month to Team at USD 50/month.

**Example flow:**
- Pro's current monthly period is June 10–July 10.
- The Customer requests Team on June 20.
- Assume target acceptance and required payment are verified for activation on June 20.

**Result:** Team becomes current on June 20, not July 10. [[subscriptions#Immediate upgrade charges|Prorated charging]] preserves the billing anchor; allowance replacement follows the target terms.

### Lower- or equal-priced different paid Plan, same currency and billing interval

A lower or equal price schedules the target at the current paid billing-period end. Different benefits do not make an equal-priced target an inferred upgrade.

**Request:** Change from Team at USD 50/month to Pro at USD 20/month.

**Example flow:**
- Team's current monthly period is June 10–July 10.
- The Customer requests Pro on June 20.
- Team remains current until July 10; scheduling grants no target access.
- Assume target activation is verified and accepted for July 10.

**Result:** Pro becomes current on July 10. The Customer does not lose the remaining Team term merely by requesting the change.

**Request:** Change from Exports at USD 20/month to Reports at USD 20/month.

**Example flow:**
- Exports is assigned for June 10–July 10.
- The Customer requests Reports on June 20. Both Plans cost USD 20/month but provide different benefits.
- Exports remains current until July 10; scheduling grants no Reports allocation.
- Assume target activation is verified and accepted for July 10.

**Result:** Reports becomes current on July 10. Synza preserves the current paid term rather than ranking the two sets of benefits.

### Paid to Free

Selecting Free does not end the current paid Plan before its billing-period end.

**Request:** Change from Pro at USD 20/month to Free.

**Example flow:**
- Pro's current monthly period is June 10–July 10.
- The Customer requests Free on June 20.
- Pro remains current until July 10.
- Assume the scheduled change is verified and accepted for activation on July 10.

**Result:** Free becomes current on July 10, not June 20 or an unrelated allowance reset date.

### Monthly paid Plan to yearly paid Plan, same currency

A higher annual amount starts an immediate payment-gated replacement. Compare the raw normalized amounts, not their monthly equivalents.

**Request:** Change from Pro Monthly at USD 20/month to Pro Annual at USD 200/year.

**Example flow:**
- Current monthly period: June 10–July 10.
- The Customer requests annual billing on June 20.
- Stripe credits unused paid monthly time and invoices a full annual target period starting June 20.
- Assume the exact invoice's paid outcome and applied target terms are verified for activation on June 20.

**Result:** Pro Annual becomes current on June 20. Its billing anchor resets to June 20, not July 10. Fresh allowance starts at accepted activation under its independently configured reset interval.

### Yearly paid Plan to monthly paid Plan, same currency

A lower monthly amount waits for the current annual period to end. A higher monthly amount permits immediate payment-gated replacement.

**Request:** Change from Pro Annual at USD 200/year to Pro Monthly at USD 20/month.

**Example flow:**
- Current annual period: December 1 through December 1 of the following year.
- The Customer requests monthly billing on June 20 during that period.
- Pro Annual remains current until the December 1 period end; intervening monthly allowance resets do not activate Pro Monthly.
- Assume target acceptance and required payment are verified for activation on December 1.

**Result:** Pro Monthly becomes current and monthly billing starts on December 1, not at the next monthly allowance reset.

**Request:** Change from Annual at USD 20/year to Monthly at USD 50/month.

**Example flow:**
- The current paid annual period has not ended.
- The Customer requests Monthly on June 20.
- Stripe credits unused paid annual time and invoices a full monthly target period starting June 20.
- Assume the exact invoice's paid outcome and applied target terms are verified for activation on June 20.

**Result:** Monthly becomes current on June 20 with a new billing anchor. The amount comparison is 50 > 20; neither interval direction nor monthly-equivalent ranking selects timing.

Allowance renewal can remain monthly under the target Feature terms. Fresh accounting starts its schedule at accepted activation.

### Different paid Plan in another currency

New-subscription Checkout can create overlapping paid periods. Local replacement requires verified target payment and confirmed source period-end cancellation.

**Request:** Change from Pro in USD to Team in EUR within the same Group.

**Example flow:**
- Pro's paid period has not ended.
- Checkout creates a new Team provider subscription. Synza verifies its captured terms and qualifying payment.
- Synza confirms Pro's cancellation at its paid-period end, then accepts local replacement in Jazz without waiting for provider termination.

**Result:** Team replaces Pro locally while provider paid periods overlap. No automatic refund, FX credit, or cross-currency proration applies. Apply allowance replacement once; retries replay the outcome.

## Accepted access

Access changes require explicit acceptance rules, not an assumption that a returned provider subscription proves payment.

Subscriptions owns acceptance and its access consequences. [[provider|Provider interfaces]] owns provider-specific verification and failure facts. [[selectPlan|Select a plan]] owns the execution sequence, including later confirmation.

Do not grant target access before the integration verifies the target terms and [[subscriptions#Qualifying settlement|required provider payment outcome]]. Record an explicit effective activation instant for accepted replacements. [[subscriptions#Scheduled activation|Scheduled activation]] defines that instant for a scheduled target; a provider event or billing-period date does not choose it.

Prospective activation preserves accepted report decisions without reconstructing historical report times or order. Do not reassign accepted consumption. [[allowances#Renewal boundaries|Allowances]] owns balances and the distinction between maintenance order and accepted business order.

Every activation path sets `effectiveAt` at acceptance. A non-null `effectiveAt` records accepted activation. Scheduled activation cannot be accepted before its boundary. [[schema#Representation status|Schema]] owns retained lifecycle facts.

An accepted assignment has a retained coverage segment and an independent termination cutoff. Initial coverage starts at effective activation. [[subscriptions#Prospective coverage restoration|Restoration]] can start a later segment without changing assignment identity or reconstructing earlier access.

[[allowances#Replacement policies|Replacement policy]] defines allowance treatment after acceptance. It does not select transition timing or monetary proration. [[allowances#Renewal boundaries|Renewal boundaries]] owns accounting when activation coincides with renewal.

## Qualifying settlement

The accepted provider payment outcome is the provider's authoritative paid result for the exact intended invoice. Verify its correlation and applied target terms separately.

- Accept Stripe's paid outcome, including applied credits, discounts, manual marked-paid outcomes, and minimum-charge debt carry-forward.
- Do not reconstruct funding provenance, audit tax or proration arithmetic, or require collected cash equal to the invoice total.
- An unrelated paid invoice, available funds, Checkout completion, or Subscription status alone does not establish the intended result.
- Trial status does not qualify automatically; no trial access policy is selected.
- Refunds and disputes are host-managed. They do not automatically reverse accepted access, allowances, or replay outcomes.

[[provider#Verification and uncertain outcomes|Provider verification]] owns correlation with the scoped Customer, operation, Subscription, item, target Price, quantity, currency, exact invoice, and service period. A zero-value paid invoice can qualify when the required evidence verifies. Missing invoice evidence is not a zero-value invoice or proof of failed payment. No invoice-free paid-activation path is selected.

## Scheduled activation

Accepting a schedule sets the earliest activation time. It does not accept target activation or grant access.

Retain the exact target version and `scheduledFor` on the purchase. The source's `acceptedFuturePurchaseId` identifies confirmed future intent. Keep `resultAssignmentId` null until activation; scheduling creates neither a target assignment nor target Entitlements.

Recovery can confirm an already-executed retained schedule update after its original boundary. Require original execution proof, the prepared boundary, current provider intent, and unchanged local authority. This confirms intent only. New scheduling cannot select an elapsed boundary; activation remains prospective and independently verified.

At or after the boundary, verify current applied target terms and required payment, or the required cancellation evidence for a Free target. Recheck source authority, confirmed intent, pending replacements, and observation freshness. Accept source end, target assignment, Fresh allowances, and activation outcome atomically at the acceptance instant. Do not backdate activation.

| Case | Accepted activation rule |
| --- | --- |
| [Before the scheduled boundary](../journeys/selectPlan.md#before-the-scheduled-boundary) | Retain confirmed future intent only; verify activation at or after the boundary. |
| [Verified activation accepted at or after the scheduled boundary](../journeys/selectPlan.md#verified-activation-accepted-at-or-after-the-scheduled-boundary) | Activate at that first acceptance instant. Do not backdate newly accepted activation to the scheduled boundary or provider billing date. |
| [Activation already accepted](../journeys/selectPlan.md#activation-already-accepted) | Retain the accepted effective instant. Delayed maintenance, a retry, or another notification does not create a new activation. |

The target is not eligible before its effective activation instant. Do not issue target allocations for periods that ended before that instant or automatically compensate the preactivation gap.

Apply [[allowances#Replacement policies|Fresh accounting]] at activation. Existing accepted eligibility and ordinary [[allowances#Renewal boundaries|lazy renewal]] remain unchanged.

These rules cover a newly activating scheduled target. They do not choose compensation or rewrite provider billing periods. [[subscriptions#Late confirmation of existing coverage|Late confirmation of an existing assignment]] follows a separate rule.

## Scheduled activation without grace

A scheduled replacement does not extend or shorten the source assignment's independently verified access period. An unresolved boundary-crossing replacement quarantines affected target activation.

If verified source terms cover access only until a boundary, source access and new allocation earning stop at that boundary unless further coverage is verified. An unverified target is not evidence for extending either. No grace period is implied.

No proof of cancellation or nonpayment is needed to let that verified period end. Ending eligibility does not cancel the Subscription, delete its records, or prove payment failure. An uncertain result remains uncertain. Reconciliation can establish further coverage later under the [[provider#Verification and uncertain outcomes|provider verification contract]].

The target grants nothing until [[subscriptions#Accepted access|its terms and required payment are verified]]. A verified Free target needs no payment when none is required.

Preserve [[allowances#Safety requirements|accepted report decisions, consumption effects, and unrelated Entitlements]]. Other eligible allocations can still provide access. Denial does not automatically assign Free; existing occupancy and unresolved work still govern [[customers#Free defaults|Free-default initialization]].

Payment can succeed while confirmation is delayed. Under no grace, the Customer can temporarily lose access from this Group despite having paid. That is an accepted trade-off, not evidence of nonpayment.

### Target activation is unverified when source coverage ends

The source stops providing access and earning allocations when its verified period ends. A scheduled target does not fill the gap without verified acceptance.

**Request:** Change from Team at USD 50/month to Pro at USD 20/month.

**Example flow:**
- Team's verified paid period is June 10–July 10.
- The Customer requests Pro on June 20; Pro is scheduled for July 10.
- Team continues to provide access through its verified term, even if Pro activation encounters a problem before July 10.
- At July 10, no further Team coverage is verified and Pro's required acceptance is still unverified, or its required payment has failed.

**Result:** From July 10, Team no longer provides access or earns new allocations, and Pro grants nothing. Records remain, and unrelated eligible Entitlements remain usable. The unresolved Group does not automatically receive Free.

These access results do not classify delayed confirmation as payment failure. When the target is first verified later, apply [[subscriptions#Scheduled activation|scheduled activation]] without backdating new target eligibility. Follow the [[selectPlan#Scheduled activation|journey examples]] for its allowance consequences. Preserve accepted report decisions and consumption effects; do not restore previous-period units.

## Late confirmation of existing coverage

Late confirmation can establish current service for an existing accepted assignment. It does not reconstruct past access or missed allowance periods.

Extending accepted coverage requires verified current applied terms and qualifying service covering local acceptance. Preserve the accepted coverage start while access remains unexpired. Once access has expired, use [[subscriptions#Prospective coverage restoration|prospective restoration]], even when invoice periods touch or overlap.

Extend only the current assignment before its accepted termination cutoff. Older evidence cannot shorten coverage, revive a superseded assignment, or refill an earned period. A valid historical invoice can complete financial observation without changing access.

Missing earlier evidence does not establish nonpayment. Do not reconstruct continuity, repair past gaps, or automatically retry work refused during the gap. Preserve [[allowances#Renewal boundaries|current-period accounting]] and accepted report results.

## Prospective coverage restoration

Verified current paid service can restore the same current assignment without establishing continuity across its preceding unverified interval.

- Verify the bound Customer, provider Subscription, exact version, currently applied terms, and qualifying paid service period. That period must cover local acceptance.
- Reconcile allowance accounting under the old segment before changing coverage. If accepted coverage has expired, start the new segment at acceptance regardless of invoice adjacency. Never move its start backward from older evidence.
- Retain assignment identity, original activation, provider ownership, allowance anchor, and current-period consumption. Grant the current unearned period once; never refill an earned or exhausted period.
- Preserve the current period identity after ordinary reconciliation. A reset that advanced the period has its own identity; do not restore the previous period's identity or unused units.
- Respect an accepted future cutoff. A source remains eligible for restoration before that cutoff, but cannot revive at or after it. Preserve future intent and unrelated assignments.
- Accept the coverage segment, allowance effects, and queued-work completion atomically. Preserve accepted report results and effects.

This rule handles current paid confirmation after either a real gap or missing earlier evidence. It promises no retrospective gap repair or arbitrary historical coverage reconstruction. Historical evidence alone cannot restore current access.

## Related work

Transition outcomes are agreed. Interface completion and technical evidence mappings remain with their owners.

[[purchases|Purchases]] owns purchase request identity and reentry. [[billingApi#Interface completion|Billing API]] covers public types and wiring. Grouped source selection is automatic, not a host-supplied source choice.

[[allowances#Replacement policies|Allowances]] owns Fresh replacement outcomes. [[catalog#Plan feature terms|Catalog terms]] owns inclusion limits and reset intervals; accounting does not select subscription transition timing.

[[provider#Dedicated integrations|Dedicated integrations]] own technical evidence mappings. [[stripe#Payment coverage evidence|Stripe coverage]] and [[stripe#Operation identity and correlation|operation correlation]] track its remaining questions.
