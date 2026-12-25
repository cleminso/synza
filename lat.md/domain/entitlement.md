# Entitlements and usage

Entitlements provide Boolean access or finite metered units from a Subscription or Purchase. Check access, report usage, and combine units without changing their source terms.

## Contents

Use `check` to read access and `report` to evaluate access or consume units.

- [Grant allocations](#grant-allocations)
- [Check Feature access](#check-feature-access)
- [Report access or usage](#report-access-or-usage)
- [Results and failures](#results-and-failures)
- [Continuation](#continuation)
- [Combine subscription and purchased units](#combine-subscription-and-purchased-units)
- [Reset recurring allowances](#reset-recurring-allowances)
- [Handle subscription changes](#handle-subscription-changes)
- [Handle failures and concurrent calls](#handle-failures-and-concurrent-calls)
- [Acceptance scenarios](#acceptance-scenarios)
- [Limits](#limits)

## Grant allocations

Accept exactly one allocation per applicable included Feature with each [[purchase#Grant access or units|Purchase]] or [[subscription#New subscriptions|Subscription]] activation. Missing and duplicate grants both violate accounting.

Bind each allocation to one source, its Customer and the exact inclusion on its accepted Plan version. Establish the Feature, effective limit and reset terms once. Preserve these facts across retries and upgrades. Separate acquisitions can grant the same Feature.

Subscription and Purchase supply the accepted version's inclusions. Reuse selected inclusions when available. Otherwise load them at acceptance. Accept the source and its grants together. Competing acceptances must not duplicate grants or restore spent units.

Store the effective limit and recurring reset interval on the allocation. Use the assignment activation as the reset anchor. Ending an assignment retains its accounting history. Customer deletion removes allocations and sources together.

## Check Feature access

Use accepted allocations and current source eligibility. Do not reconstruct or revalidate Plan inclusions during Check, Report or Customer summaries.

| Concept | Question |
| --- | --- |
| Allocation | What did one accepted source grant for this Feature? |
| Eligibility | Can this source contribute now, given activation, restrictions and cutoffs? |
| Effective access | Do eligible allocations grant access or cover the requested units? |
| Consumption | Which metered balances did an accepted Report reduce? |

`check({ customerId, featureId, required? })` evaluates current access without consuming or reserving units. `required` defaults to `1`.

Trusted server calls require an existing Customer. Promise and Effect surfaces share inputs, results, validation, and acceptance rules. Validate request shape on every invocation. The host authenticates, resolves the Customer, and authorizes each invocation under [[authorization#Host boundary]].

Reject unexpected own enumerable fields with `INVALID_INPUT` before evaluating access or deducting units. Both calls accept `customerId` and `featureId`. Only `check` accepts `required`. Only `report` accepts `amount`.

- Derive combined access and balance. Do not store a second authoritative allocation.
- Trust accepted source relationships. Missing or conflicting source facts encountered during evaluation are operational errors, not denials. Ordinary reads need not search for allocations outside the selected sources.
- Metered Features have finite allowances. Boolean Features provide access without quantity accounting.
- [[catalog#Define Features]] and [[catalog#Include Features in Plans]] own Feature kind, accounting unit, limit, and reset interval.
- [[subscription#Renewal and payment failure]] owns accepted paid lifecycle eligibility. Apply explicit End and replacement cutoffs. Invoice-period expiry alone does not stop access.
- Free assignments need no payment. Pending or scheduled selections grant no early access.
- Purchased allocations come from accepted purchases under [[purchase#Grant access or units]].
- With no eligible Entitlement, deny access. For metered access, compare the requested quantity with the exact sum of eligible remaining units.
- Require positive safe-integer report amounts and check thresholds, defaulting to `1`. Reject zero, negative, fractional, non-finite, and unsafe values. Never silently round or rescale units.
- Keep aggregate arithmetic exact even when the combined balance exceeds the safe-number range.
- A check reserves nothing. Another report can consume units before a later report.

For `check` and `report`, a Feature is known if declared by the host or retained in the billing store. Omission does not revoke existing grants. Return `INVALID_INPUT` for an unknown Feature and `NOT_FOUND` for a missing Customer. Deny access if a known Feature has no eligible allocation.

## Report access or usage

Each report evaluates current access. Metered reports consume the full quantity or none.

`report({ customerId, featureId, amount? })` returns the Boolean access decision or consumes metered allowance for that call. `amount` defaults to `1`. The existing-Customer, execution-surface, and host-authorization rules above also apply to reports.

Report one credit for a successful model request:

```ts
const result = await billing.report({
  customerId: "org_123",
  featureId: "credits",
  amount: 1,
});
```

1. Validate the Customer, known Feature, and quantity.
2. Evaluate eligible allocations and due recurring resets.
3. For a Boolean Feature, succeed if access is eligible; otherwise refuse. Deduct nothing and return `consumed: null`.
4. For a metered Feature, consume the full quantity if the combined balance suffices; otherwise refuse without deduction.

Boolean reports record no usage. Their quantity is validated but does not affect the access decision.

## Results and failures

Report results describe the accepted access or consumption decision, not a balance snapshot.

| Result                                              | Meaning                                                                                                     |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Check: `allowed: true`, `balance: null`             | Eligible Boolean access, without quantity accounting.                                                       |
| Check: `allowed: false`, `balance: null`            | No eligible allocation for the known Feature.                                                               |
| Metered check: `balance: { remaining: bigint }`     | Exact combined balance; `allowed` compares it with `required`. Zero remains distinct from absent allowance. |
| Boolean report: `success: true`, `consumed: null`   | Eligible access; no quantity accounting.                                                                    |
| Boolean report: `success: false`, `consumed: null`  | No eligible access; no quantity accounting.                                                                 |
| Metered report: `success: true`, `consumed: bigint` | The full normalized amount was accepted for this call.                                                      |
| Metered report: `success: false`, `consumed: 0n`    | A business refusal with zero deduction.                                                                     |

Keep invalid input, authorization failure, missing Customer, operational failure, and uncertain acceptance separate from business refusal. Operational failure or uncertainty does not prove that no deduction was accepted.

If acceptance is unconfirmed, return `OUTCOME_UNKNOWN` under [[billingApi#Shared errors]], not success or a synthetic refusal.

## Continuation

Each report call evaluates current allowance. Identical inputs do not identify an earlier call or replay its result.

After timeout or interruption, follow [[allowance#Uncertain acceptance]]. Do not blindly retry: the first call may have deducted units. A balance read alone cannot identify which call consumed them.

Host work is outside report acceptance. Check → application work → report is not a reservation or an atomic operation spanning that work. The host must handle a report refusal after a successful check.

[[reportUsage#Example: Run a model]] explains the host's application work. These calls add no pending-attempt registration, status-polling API, or separate allowance recovery command.

## Combine subscription and purchased units

Spend recurring units first, earliest reset first, then purchased units. This preserves purchased units when unused recurring units reset.

[[allowance#Allocation ordering]] owns stable tie-breaking. Each allocation retains its source; combining balances does not merge allocations.

Purchased units do not reset or expire. [[purchase#Grant access or units]] owns their validity and preservation during subscription changes.

For example, the workspace has 2 Go credits and 1,000 purchased credits. A 5-credit report consumes 2 from Go and 3 from the pack. The next monthly reset restores 1,000 Go credits and leaves 997 purchased credits.

## Reset recurring allowances

Recurring allowances reset on an activation-anchored UTC schedule, independently of provider billing periods.

- Use the accepted assignment activation instant, not row insertion time. Preserve the anchor across ordinary renewal and repeated setup.
- `day` and `week` use one-day and seven-day periods from the anchor. `month` and `year` use calendar boundaries calculated from the original anchor.
- Clamp a missing calendar day without moving later boundaries. A monthly January 31 anchor reaches February's last day, then March 31. A yearly February 29 anchor returns to February 29 in a leap year.
- At a reset boundary, the new period begins. Expired unused units do not carry forward.
- Evaluate resets lazily during current checks and reports. Calculate the current period directly; delayed evaluation does not accumulate missed grants or require one operation per missed period.
- Checks, summaries, and refused reports must use the effective current-period balance. They need not persist a reset.
- Repeating evaluation in the same period preserves its consumption. [[allowance#Stored period marker]] owns stored-boundary validation and advancement.

## Handle subscription changes

Restoration keeps assignment identity, allowance clocks, and current-period consumption. Evaluate the [[entitlement#Reset recurring allowances|current period]]; grant no Fresh units or accumulated historical allowances.

Compare assignment, allowance and Activity effects in [[subscription#Billing and allowances]].

[[subscription#Change a Plan#Replacement allowances]] owns Fresh grants and source ineligibility. [[allowance#Reset and lifecycle ordering]] owns ordering with reports and resets.

## Handle failures and concurrent calls

Accept decisions against current eligibility and accounting. Invalid input and authorization failures deduct nothing.

[[allowance#Atomic acceptance]] orders reports, resets, removal, and lifecycle changes. Accept required reset advancement with the deduction. Reset evaluation must preserve same-period deductions. Change no unrelated allocations.

Return an accepted result only after authority confirmation. Follow [[entitlement#Continuation]] for uncertain outcomes and host work outside acceptance.

## Acceptance scenarios

These cases cover combined balances, reset boundaries, and accounting order. [[reportUsage#Reporting scenarios]] covers Boolean reports, concurrent calls, and lost results.

| Scenario                                                                           | Required observation                                                                                                            |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| A call supplies zero or a negative/fractional/non-finite/unsafe amount             | Reject input without deduction.                                                                                                 |
| A known metered Feature has no eligible allocation                                 | Refuse with zero deduction.                                                                                                     |
| A check combines eligible balances whose total exceeds the safe-number range       | Return and compare the exact total without rounding or an aggregate cap.                                                        |
| After a due reset, the allowance is 10 and a report requests 11                    | Refuse with zero deduction. The effective current-period balance remains 10.                                                    |
| Two allocations have 3 and 4 units; a report requests 6                            | Evaluate current eligible balances atomically. Consume 6 in the agreed order if sufficient; otherwise refuse without deduction. |
| Two allocations reset at different boundaries                                      | Consume the earlier-reset allocation first; equal boundaries use the stable tie order.                                          |
| Recurring and purchased balances are 10 each; a report consumes 10 before reset    | Consume the recurring units. The 10 purchased units remain when the recurring allocation resets.                                |
| Recurring balance is 3 and purchased balance is 4; a report requests 5             | Consume 3 recurring and 2 purchased units. Keep 2 purchased units.                                                              |
| Purchased units remain through subscription renewal, replacement, or reset         | Do not replenish, expire, or remove those units solely because the subscription changes.                                        |
| Two identical calls each request 3 from 10, with no other accounting change        | Both succeed; the remaining balance is 4.                                                                                       |
| A report races with verified ineligibility or End                                  | Use one valid acceptance order; do not mix old eligibility with incompatible balances.                                          |
| A monthly January 31 or yearly February 29 anchor crosses shorter calendar periods | Clamp each boundary from the original anchor; do not retain a shortened day permanently.                                        |
| Access resumes after several missed reset periods                                  | Grant only the current period's normal allocation, not accumulated missed grants.                                               |
| A 10-unit period has consumed 4; evaluation or eligibility restoration repeats     | Keep 6 available in that period. A valid new period receives its normal 10.                                                     |
| A reset and report race at a boundary                                              | Accept one consistent reset/deduction result; later evaluation cannot erase the deduction or refill the same period.            |
| Stored accounting is ahead of the decision clock                                   | Return an operational error without rewinding accounting or granting again.                                                     |

## Limits

Reports and resets require no report identity, retained report decisions, or separate recovery workflow.

Consumption and reset request no provider mutation, usage charge or invoice synchronization. Subscription eligibility follows [[stripe#Verification by operation#Lifecycle changes]]; purchased allocations follow [[purchase#Grant access or units]].

Preserve assigned terms, allocation identities, anchors, current-period consumption, and unrelated allocations across restart and implementation changes.

Unlimited metered allowances are unsupported. Fractional metering, historical analytics, backdating, and reservations are excluded.

The host configures limits and reset intervals in metered Plan inclusions under [[catalog]]. Provider recurring charges remain separate from allowance accounting. No replacement selector, renewal selector, or allowance-preview API is added.

Checks and reports add no browser command or Customer-bound facade.

[[billingApi]] defines shared calling conventions and errors; [[runtime]] defines runtime integration.
