# Allowance accounting

Jazz accepts allowance decisions against current eligibility, allocation balances, and reset boundaries.

## Contents

The domain owns decisions; this topic owns their local acceptance.

- [Decision evidence](#decision-evidence)
- [Atomic acceptance](#atomic-acceptance)
- [Allocation ordering](#allocation-ordering)
- [Uncertain acceptance](#uncertain-acceptance)
- [Reset and lifecycle ordering](#reset-and-lifecycle-ordering)
- [Stored period marker](#stored-period-marker)
- [Compatibility boundary](#compatibility-boundary)

## Decision evidence

Establish the evidence needed for each decision. Authorized writers preserve [[entitlement#Grant allocations|grant invariants]]. Ordinary evaluation is not a complete historical audit.

- Eligible Subscription access establishes Boolean access. Sufficient recurring units fund a Report without reading Purchases.
- A metered Check needs the exact combined balance. Distinguish eligible zero allowance from absence. A refused Report needs proof of insufficient funding, not this distinction.
- A successful Report needs sufficient funding in [[allowance#Allocation ordering|spending order]]. Evaluate recurring resets even when stored balances are zero.
- [[customer#Customer summaries]] require all eligible allocations, including exhausted purchases.

Reject invalid selected evidence and competing claims that can affect the decision. Do not treat a missing or invalid metered balance as exhaustion or absence. Reject duplicate claims on a selected source and Feature even when one balance is zero. Unrelated exhausted purchases need not be inspected.

## Atomic acceptance

Accept deductions against the effective current-period allowance at the Jazz authority. Persist any period change needed to record a deduction in the same transaction.

For `check()`, evaluate eligibility, terms, balances, and due resets together. Include changes the authority accepted before the check began. For example, if another client revoked access, a stale local copy cannot grant it. A check consumes and reserves nothing.

Trust [[entitlement#Grant allocations|accepted grant terms]]. Evaluate Customer identity, effective start, eligibility, cutoffs and accounting together. Boolean reports change no accounting.

Evaluate recurring allowances of current assignments and purchased allowances independently. Exclude permanently ended assignments without deleting accounting history. Skip accounting for confirmed ineligible sources. Missing or conflicting [[entitlement#Check Feature access|source facts]] encountered during evaluation do not establish ineligibility.

Use one decision instant for eligibility and due periods in each acceptance attempt. Read UTC time from the [[deployment#Synza deployment#Supported targets|executing backend]] during the attempt. Do not use the caller's timestamp or request arrival time.

In [[simulation#Advance billing time|simulation]], use the Customer's accepted billing time instead, including for activation anchors. Operational time must not advance that clock.

The authority must validate the relevant predicates and writes against competing reports, resets, removal, and lifecycle changes. Outcomes must match a valid serial order across independent clients, not only calls in one process.

A process-local mutex or atomic write batch alone cannot establish eligibility and balance safety across clients.

[[entitlement#Report access or usage]] owns full-or-zero deductions and current-period evaluation. [[storage#Jazz transaction acceptance]] owns general acceptance mechanics; [[allowance#Uncertain acceptance]] owns report continuation.

Return an accepted result only after authority confirmation. Retry confirmed conflicts with fresh transaction reads and a fresh decision instant within the call. Do not repeat provider calls or host application work in database retries.

## Allocation ordering

[[entitlement#Combine subscription and purchased units]] owns recurring-first spending. Use a stable order within each source type. If two grants reset together and one ends, the spending order affects how many units remain on the other grant.

- Recurring: earliest next reset, then earliest current-period start, then Entitlement ID in ascending lexical order.
- Purchased: Entitlement ID in ascending lexical order.

## Uncertain acceptance

Unconfirmed acceptance returns `OUTCOME_UNKNOWN`. A timeout or lost response does not prove rejection.

Do not automatically resubmit after uncertain acceptance. Retry only after confirmed transaction rejection under [[storage#Jazz transaction acceptance]]. A separate call evaluates current allowance and can deduct again.

## Reset and lifecycle ordering

Evaluate due periods and eligibility within the same acceptance boundary as consumption.

Preserve current-period consumption during repeated evaluation and same-assignment restoration. A valid later period receives its normal allowance under [[entitlement#Reset recurring allowances]].

Reject invalid clock/accounting state without destructive rewinds. In particular, keep the period-ahead guard; do not use clock rollback to reset consumed units.

[[subscription#Scheduled activation]] and [[subscription#Change a Plan#Replacement allowances]] own once-only Fresh activation. These accounting changes, reports, and resets must produce results consistent with a serial order. Do not move accepted deductions to successor allocations.

| Accepted order                                                                               | Result                                                                                                                                 |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Go resets when Go Plus activates | Grant 4,000 Go Plus credits once. Exclude Go credits. Repeated activation preserves later consumption. |
| An 80-unit report succeeds against source limit 100, then replacement grants target limit 20 | Preserve the source report and grant 20 Fresh target units.                                                                            |
| Replacement grants 20 target units before an 80-unit report, with no other allocation        | Refuse against the target's 20 units. Do not use the old source balance.                                                               |

## Stored period marker

Start metered allocations at the accepted limit. Require a balance between zero and that limit. Only recurring allowances have an accounting period.

Require a valid period on the [[entitlement#Reset recurring allowances|original schedule]]. Preserve the current period's balance. For an earlier period, use the full current allowance. Reject invalid, future or unrepresentable accounting without writes. Never clamp or rewind.

## Compatibility boundary

The acceptance guarantee applies across supported clients sharing one authority.

[[runtime#Upgrade preservation|Supported upgrades]] preserve accepted consumption and reset schedules.
