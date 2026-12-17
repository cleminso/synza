# Allowance accounting

Jazz accepts allowance decisions against current eligibility, allocation balances, and reset boundaries.

## Contents

The domain owns decisions; this topic owns their local acceptance.

- [Atomic acceptance](#atomic-acceptance)
- [Allocation ordering](#allocation-ordering)
- [Uncertain acceptance](#uncertain-acceptance)
- [Reset and lifecycle ordering](#reset-and-lifecycle-ordering)
- [Stored period marker](#stored-period-marker)
- [Compatibility boundary](#compatibility-boundary)

## Atomic acceptance

Accept deductions against the effective current-period allowance at the Jazz authority. Persist any period change needed to record a deduction in the same transaction.

For `check()`, evaluate eligibility, terms, balances, and due resets together. Include changes the authority accepted before the check began. For example, if another client revoked access, a stale local copy cannot grant it. A check consumes and reserves nothing.

Read Customer identity, source eligibility, applicable cutoffs, retained terms, and allocation accounting through the accounting transaction. Boolean reports use the same eligibility checks but change no accounting.

Use accepted source eligibility and the exact Feature inclusion. Purchase and Subscription establish the commercial terms when granting access. Do not revalidate prices or repeat [[subscription#New subscriptions#Billing cycle selection|billing cycle selection]] during checks, reports or summaries.

Skip balance and reset checks for confirmed ineligible sources. Do not treat missing or conflicting [[entitlement#Check Feature access|source facts]] as proof of ineligibility.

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

[[subscription#Replace a scheduled change#Scheduled activation]] and [[subscription#Change a Plan#Replacement allowances]] own once-only Fresh activation. These accounting changes, reports, and resets must produce results consistent with a serial order. Do not move accepted deductions to successor allocations.

| Accepted order                                                                               | Result                                                                                                                                 |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Go resets when Go Plus activates | Grant 4,000 Go Plus credits once. Exclude Go credits. Repeated activation preserves later consumption. |
| An 80-unit report succeeds against source limit 100, then replacement grants target limit 20 | Preserve the source report and grant 20 Fresh target units.                                                                            |
| Replacement grants 20 target units before an 80-unit report, with no other allocation        | Refuse against the target's 20 units. Do not use the old source balance.                                                               |

## Stored period marker

For resetting allocations, `nextResetAt` is the end of the stored accounting period. Purchased units have no reset marker. [[entitlement#Check Feature access]] owns source integrity; [[entitlement#Combine subscription and purchased units]] owns spending order.

Each metered allocation requires the source inclusion's immutable `limit` and a `balance` within `0 ≤ balance ≤ limit`. Require `nextResetAt` for resetting allocations. Reject it for purchases.

For example, if an accepted purchase grants 10 units but the balance is 11, fail without writes. Do not clamp the balance.

For resetting allocations, initialize the balance to the limit and the marker to the first reset boundary. Use the source inclusion's reset interval and the assignment's accepted activation anchor.

Calculate the current period and its next boundary from the original assignment activation and immutable reset interval under [[entitlement#Reset recurring allowances]]. Validate that the stored marker is an exact boundary after activation.

| Stored marker versus the current period's next boundary | Result                                                                                                     |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Equal                                                   | Preserve the stored balance.                                                                               |
| Earlier                                                 | Use `limit` as the effective balance. Accept any marker advancement with the deduction or persisted reset. |
| Later                                                   | Reject the future accounting state without mutation.                                                       |

At an exact boundary, the new period has started. Calculate missed periods directly from the original anchor, not by adding intervals to a previously clamped marker.

Return an operational error for invalid, noncanonical, future, or unrepresentable accounting state without writes. This is not an insufficient-balance refusal.

Checks, summaries, and refused reports need not persist a due reset. Eligible allocations use the effective current-period balance; [[entitlement#Handle subscription changes]] owns restoration and links to replacement rules.

Verify a due reset with two independent Jazz clients. Start with one allocation, limit 100, and stored balance 40. Keep both reports in the new period.

1. Client A reports 10. Client B verifies stored balance 90 and the next reset boundary.
2. Client B checks access and sees 90. It reports 10.
3. Client A verifies stored balance 80 and the same reset boundary.

## Compatibility boundary

The acceptance guarantee applies across supported clients sharing one authority.

[[runtime#Upgrade preservation|Supported upgrades]] preserve accepted consumption and reset schedules.
