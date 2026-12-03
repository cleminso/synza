# Allowances

Entitlements are customer feature allocations. Effective access and available allowance are calculated from eligible allocations, not stored as a second authoritative model.

## Table of contents

Consumption, replay, renewal, and replacement outcomes are agreed. Deferred analytics and implementation work are listed below.

- [Actions](#actions)
- [Allocations and access](#allocations-and-access)
- [Quantity accounting](#quantity-accounting)
- [Check eligibility](#check-eligibility)
- [Report eligibility](#report-eligibility)
- [Report identity and replay](#report-identity-and-replay)
- [Report decision time](#report-decision-time)
- [Renewal](#renewal)
- [Consumption ordering](#consumption-ordering)
- [Replacement policies](#replacement-policies)
- [Renewal boundaries](#renewal-boundaries)
- [Replacement examples](#replacement-examples)
- [Safety requirements](#safety-requirements)
- [Deferred analytics](#deferred-analytics)
- [Related work](#related-work)

## Actions

These actions cover Entitlement accounting and derived access. [[storage#Allowance evaluation|Storage]] owns execution and verification limits.

| Action | Business result | Owning contract |
| --- | --- | --- |
| Check access | Evaluate current eligibility and allowance without consuming or reserving units. | [[allowances#Check eligibility]] |
| Report consumption | Accept the full quantity or a retained refusal, with lasting replay evidence. | [[allowances#Report eligibility]], [[allowances#Report identity and replay]] |
| Initialize allocations | Create new Entitlements without resetting existing allocations during setup. | [[allowances#Safety requirements]] |
| Renew allowance | Process eligible boundaries using the assigned terms and original schedule. | [[allowances#Renewal]], [[allowances#Renewal boundaries]] |
| Apply replacement accounting | Apply Fresh or Continue while preserving consumption and unrelated allocations. | [[allowances#Replacement policies]] |
| Reconcile current periods | Preserve accepted report results and consumption effects without granting twice. | [[allowances#Renewal boundaries]] |

## Allocations and access

Keep catalog terms, customer allocations, and combined results distinct without introducing a separate Grant entity.

- [[catalog|Plan feature terms]] describe what a plan version offers.
- An Entitlement records one Customer's allocation of one Feature.
- Metered allocations retain current-period consumption, earning state, period identity, ordinal, and anchor. Derive the limit from immutable assigned terms and earning state, then derive remaining balance. Boolean allocations have no metered balance.
- Multiple eligible allocations combine for access checks and consumption. A combined result does not erase individual allocation identity or source.

## Quantity accounting

Consumption uses whole accounting units with exact arithmetic. [[catalog#Features|Feature terms]] define what one unit means.

- A report amount defaults to `1`. Otherwise require a positive safe-integer number; reject zero, negative, fractional, non-finite, and unsafe values before accepting a consumption decision.
- Never silently round consumption or change a Feature's unit to make an amount valid. Fractional quantity support is deferred until its precision, range, and equality rules are agreed.
- Addition, subtraction, comparison, and scoped consumption counts must remain exact. Safe individual inputs do not bound combined totals or cumulative current-period consumption.
- [[storage#Exact quantity representation|Storage]] owns exact integer representation and its remaining range constraints. A representation limit must not silently round, truncate, or limit available allowance.

## Check eligibility

A check evaluates current access and available allowance for an existing Customer and a known Feature. It neither consumes nor reserves units.

- An eligible Boolean allocation allows access without a metered balance.
- With no eligible Entitlement, access is denied.
- For eligible metered Entitlements, sum their exact available units. Allow the request when that sum covers the requested threshold.
- Evaluate eligible periods under [[allowances#Renewal boundaries|renewal rules]]. A successful check does not guarantee that a later report will succeed.

[[billingApi#Allowance checks and reporting|Billing API]] owns the optional positive safe-integer `required` threshold, its default, and input shape. [[billingApi#Allowance results|Result encoding]] distinguishes absent metered balance from exhausted eligible allocations. [[storage#Allowance evaluation|Storage]] owns lazy evaluation.

An unknown Feature is invalid check input. Return `INVALID_INPUT`, not an access denial. A known Feature without an eligible Entitlement remains an ordinary denial.

## Report eligibility

A new report targets a known metered Feature. Feature-kind validation is separate from allowance availability.

- An unknown Feature or a Boolean Feature is invalid report input. Return a validation error without accepting a report decision or binding its identity.
- A known metered Feature with insufficient eligible allowance produces a business refusal with zero consumption. This includes having no eligible allocation.
- These rules classify new attempts. Existing identities follow [[allowances#Report identity and replay|replay and conflict rules]] before current allowance evaluation.

Removing a Feature from current Plan terms does not erase its historical identity or accepted report decisions. An identical accepted report still replays; loss of current eligibility does not turn it into invalid input or a new refusal.

## Report identity and replay

One caller-supplied report identity names one consumption attempt for one Customer within one billing instance, not one Feature.

The first accepted business decision establishes the identity's intent: Feature and normalized amount. Omitted amount and explicit `1` are identical intent. Reusing the identity with different intent conflicts; it must not consume or replace the original decision. An application operation reporting two Features needs two report identities. Different Customers can independently use the same report identity.

Concurrent identical requests produce one accepted decision and replay it without duplicate deductions. Preserve both successful consumption and business refusal. A new attempt after a refusal requires a new identity.

Replay returns the original decision without reevaluating current allowance eligibility. Validate request shape and current authorization on every request under [[authorization#Host boundary|host authorization rules]]. Validation and authorization failures do not establish a consumption decision or bind its identity, including [[allowances#Report eligibility|invalid targets]] for new attempts. Report identity is not bound to a login session.

A replayed success describes earlier consumption; it does not authorize new application work. A historical refusal can remain refused while the current balance is positive. Renewal continues normally.

Keep replay protection while the same Customer identity is retained. Subscription cancellation or payment failure must not erase it. This requires lasting evidence of successes and refusals, with no automatic expiry; the storage cost is deliberate. Final full Customer deletion is the exception under [[customers#Removal|Customer removal]].

Retain Customer, attempt identity, Feature, normalized amount, and success. Derive consumed quantity from amount and success. Store no decision timestamp, sequence, or per-allocation deduction list. Replay does not reconstruct allocation history or repeat consumption.

## Report decision time

Use Synza's decision instant for new reports, not request arrival, an earlier read, or a caller-supplied occurrence time. Caller backdating is not supported.

Sample the decision instant inside each transaction attempt. Retain success or refusal, not that instant or historical decision order. Replay never reevaluates the decision. After confirmed conflict rejection, reread state and sample again under the same identity.

Uncertain acceptance requires reconciliation under the same identity. A missing receipt alone does not prove rejection or permit an automatic new decision.

Fresh sampling does not guarantee a monotonic clock or valid accounting state. Preserve clock/state validity checks, including the period-ahead and Continue safety guards.

[[storage#Report acceptance|Storage]] owns atomic acceptance and ordering guarantees.

## Renewal

At each eligible reset, discard unused units and make the assigned Plan version's full allocation available for the new period.

The host configures the limit and reset interval. Renewal has no policy selector. [[schema#Representation status#Accounting query validation|Accounting query validation]] records storage verification limits.

## Consumption ordering

Consume eligible allocations with the earliest reset boundary first. For equal boundaries, use the original allocation boundary, earliest first, then stable allocation identity.

## Replacement policies

Replacement policy controls an inclusion when its target Plan version replaces another assignment. It is separate from renewal and does not authorize a payment or establish payment acceptance.

| Policy | Accepted replacement outcome |
| --- | --- |
| Fresh | Make predecessor units ineligible, grant the full target allowance once, and start a new schedule at accepted activation. Preserve accepted report decisions and consumption effects. |
| Continue | Keep the predecessor's period and anchor. Adjust its current-period allowance to the target limit while retaining scoped consumption. |

Match the same Feature and unit meaning within the replaced assignment only. Continue requires the same reset interval. Reject incompatible continuation; do not silently substitute Fresh. Removed Features lose eligibility. Unrelated Entitlements remain unchanged.

A Feature absent from the replaced assignment receives its full target allowance once, with a schedule starting at accepted target activation. It does not inherit another Feature's schedule. Activation at a renewal boundary does not grant both an initial and a renewal allocation. Removing then re-adding a Feature follows this rule; an older ended assignment is not its predecessor.

For Continue, available allowance is `max(0, target limit - consumed current-period units)`. Retain the full consumption count across replacements, including consumption above a reduced target limit. Do not infer it from the limit minus a combined balance.

Each Continue successor inherits the cumulative consumption for the same allowance period once, then adds later consumption. Do not add earlier assignments' inherited totals again. Subsequent renewals use the target terms.

Use the activation instant accepted by [[subscriptions#Scheduled activation|Subscriptions]] for a scheduled target. Fresh starts its schedule at that instant. Continue applies the inherited current period; an earlier period start does not grant target access before activation.

The target inclusion owns policy selection under [[catalog#Plan feature terms|Catalog terms]]. Omitted replacement policy means Fresh; Continue is opt-in. Accounting exposes a transaction-composable operation; [[subscriptions|Subscriptions]] still owns accepted transition integration.

## Renewal boundaries

Renewal uses an activation-based UTC schedule. Execution frequency must not change the allowance earned during eligible periods.

Anchor an initial or Fresh schedule to accepted assignment activation, not allocation insertion or provider billing dates. Continue inherits the predecessor's schedule under [[allowances#Replacement policies|replacement rules]]. Preserve the original anchor across ordinary renewals and Customer setup. Compute calendar boundaries from that anchor; clamp missing days without shifting subsequent boundaries. For example, a monthly January 31 anchor reaches February's last day, then March 31.

Apply logically due boundaries in chronological order during eligible periods. At each boundary, discard unused units, begin a new consumption period, and grant the assigned allowance once.

At a boundary, the previous period's unused units become unavailable and the new allocation becomes available. [[storage#Allowance evaluation|Storage]] owns when maintenance runs; execution timing must preserve these boundary outcomes.

When an accepted Continue replacement takes effect exactly at an inherited renewal boundary, the target owns that boundary. Discard previous-period unused units and grant the target allowance once. Earlier boundaries use source terms; units lost there remain lost.

Renewal and reconciliation must produce the same current result for the same accepted reports and replacements in the same business order. This does not make reports and replacements interchangeable. Preserve each accepted report's success or refusal, consumed quantity, and consumption effects. Do not retrospectively reassign consumption or turn an accepted success into a refusal.

If source renewal already ran at the shared boundary, derive the target-owned current-period result while retaining cumulative consumption for that period. Do not restore previous-period units or grant both source and target allowances. Do not replay accepted reports under a different Plan.

[[subscriptions|Subscriptions]] owns eligibility during lifecycle transitions. A missed boundary alone does not establish eligibility or payment.

For [[subscriptions#Late confirmation of existing coverage|late-confirmed coverage of an existing accepted assignment]], derive the current eligible period from the original anchor and applicable terms. Only its remaining units become available, once. Preserve current-period consumption and accepted report results and effects. Exclude superseded periods and coverage gaps; payment alone does not establish continuity. Repeated confirmation must not refill an already earned period.

For [[subscriptions#Prospective coverage restoration|prospective restoration]], reconcile under old coverage before moving the segment start. The current unearned period can earn once at restoration, not at an uncovered historical boundary. Retain its reconciled identity, anchor, and consumption; an earned period never refills.

This catch-up rule does not backdate [[subscriptions#Scheduled activation|new scheduled-target activation]]. Immediate termination stops access and new earning at its verified instant; accepted report decisions, consumption effects, and unrelated Entitlements remain unchanged.

## Replacement examples

These examples distinguish supported outcomes. Quantities illustrate the rules; they are not Synza defaults. Each example assumes eligible allocations and verified replacement acceptance.

### Increase the limit

Continue retains current-period consumption and the original reset boundary.

The source provides 2,000 units. A report consumes 1,200, leaving 800. Continue to a limit of 5,000 leaves **3,800** units, not a full 5,000. Fresh instead grants **5,000** and starts a new schedule.

### Lower a limit, then increase it

A reduced limit can leave no available base without erasing consumption or creating monetary debt.

With 1,200 base units consumed, Continue to a limit of 1,000 leaves **zero** available base. Continue later to 2,000, with no intervening consumption, leaves **800**, not 1,000. The consumed count remains 1,200 throughout.

### Continue across several assignments

Each successor inherits one cumulative consumption count, not a sum of predecessor totals.

Assignment A consumes 400 base units. B continues that period and consumes another 100. C continues from B with **500** base units consumed, not 900.

### Replace exactly at renewal

The target owns an inherited renewal boundary when Continue is effective there, even if source renewal was processed first.

There are 800 unused units before the boundary. The source limit is 2,000 and the target limit is 5,000.

Discard the 800 and grant 5,000 once. The result is **5,000**, not 5,800 or 7,000. Source renewal already processed at this boundary must reconcile to that result. Losses at earlier boundaries remain final.

### Preserve accepted consumption

Changing the order of accepted reports and replacements can change the balance. Changing only renewal processing order must not.

Both the report and verified Continue replacement are accepted at the renewal boundary, in that business order. Source renewal discards unused units and grants 100. The report consumes 80; Continue is then accepted with a target limit of 20.

The replacement follows the report in accepted business order, not at an instant after the boundary. This example does not permit backdating delayed provider confirmation under [[subscriptions#Scheduled activation|scheduled activation rules]].

Keep the accepted 80-unit deduction and success. Available allowance is `max(0, 20 - 80) = 0`. Do not rewrite the report as a refusal or move its deduction to another allocation.

If replacement was accepted before the report instead, the target has 20 and the 80-unit report is refused. This is a different business order, not a reconciliation discrepancy.

## Safety requirements

Model simplicity must preserve accounting correctness.

- Repeating the same identified usage attempt must not consume allowance twice.
- Related accounting changes must be accepted atomically under [[storage#Report acceptance|the acceptance contract]].
- A usage report consumes its entire requested quantity or none of it. If the effective eligible balance is insufficient, reject consumption without deducting from any Entitlement. Due renewal still applies; rejection does not freeze the balance or preserve previous-period units. The exact failure response belongs to the reporting interface.
- Reset behavior must be explicit and must not silently lose or duplicate allowance.
- Repeating Customer setup or synchronizing a profile must not duplicate an existing allocation or restart its consumption.
- Repeating replacement acceptance must not grant again, restart an inherited schedule, restore previous-period units, or change unrelated Entitlements. Target access requires [[subscriptions#Accepted access|verified acceptance]].

Preserve existing allocation identities, remaining balances, reset boundaries, current-period consumption, and report replay evidence during setup and restart. When [[customers#Free defaults|default initialization]] creates a new assignment after ended history, create new allocations; do not restore or reset the old ones.

[[reportUsage|Report usage]] defines the journey. These are required outcomes, not claims of implemented or verified behavior.

## Deferred analytics

Historical usage analytics is outside the current scope. [[historicalUsageAnalytics|Historical usage analytics]] records it for later consideration, not as an implementation requirement.

Current checks follow [[allowances#Check eligibility|check eligibility]], with public encoding in [[billingApi#Allowance results|Allowance results]]. New reports use the agreed [[allowances#Report decision time|decision time]]. Current-period counters serve accounting; retained intent and results serve replay. Historical boundary explanations and actual historical allocation attribution are not promised.

Subscription eligibility and transitions belong to [[subscriptions|Subscriptions]]. [[purchases#Reentry and replay|Purchases]] owns purchase replay; exact public types remain [[billingApi#Interface completion|interface work]].

## Related work

Accounting outcomes are agreed. Execution and representation work remain with their owners.

[[storage#Allowance evaluation|Storage]] owns maintenance and replacement-reconciliation implementation. [[schema#Representation status#Accounting query validation|Schema]] owns query-cost validation; [[billingApi#Interface completion|Billing API]] owns public types and wiring.
