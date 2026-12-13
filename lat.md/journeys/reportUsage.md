# Report usage

Check access, report Boolean access or metered consumption, and handle uncertain acceptance. [[entitlement]] owns the business rules.

## Contents

The host authorizes application work. Synza accepts allowance accounting, not the application work itself.

- [Goal and flow](#goal-and-flow)
- [Example: Run a model](#example-run-a-model)
- [Failure and continuation](#failure-and-continuation)
- [Reporting scenarios](#reporting-scenarios)

## Goal and flow

The host reports a known Feature for an existing Customer.

1. The host resolves and authorizes the Customer. An optional check uses [[entitlement#Check Feature access]] and reserves no units.
2. The host supplies the Customer, Feature, and quantity. Validate the request.
3. Evaluate source eligibility and due recurring resets. A Boolean report returns the access decision without deduction. A metered report prepares the full deduction or a refusal.
4. Confirm the decision and any accounting under [[allowance#Atomic acceptance]].
5. Return the result under [[entitlement#Results and failures]].

If application work occurs between check and report, another report can exhaust the balance first. Synza does not make that application work exactly once or guarantee its later deduction.

## Example: Run a model

Workspace `org_123` has [[catalog#Set prices and billing cycles|Go]] and 1,000 credits. The host charges one credit for a successful request to this premium model.

1. Authorize the request. Check `premium_models` and one unit of `credits`. Stop if either check denies access.
2. Run the model. If the request fails, report no consumption.
3. On success, [[entitlement#Report access or usage|report one credit]].
4. If no other balance changes, 999 credits remain. If another report exhausted the balance first, handle the refusal even though the model returned a result.

If the report result is unknown, do not automatically repeat the report or the model request. The first deduction may have succeeded.

## Failure and continuation

A lost response does not prove that consumption failed.

Follow [[entitlement#Continuation]] and [[allowance#Uncertain acceptance]]. A separate report call is independent and can deduct again.

Confirmed conflicts cause fresh accounting evaluation, not another application action. Unconfirmed acceptance remains unknown.

[[entitlement#Acceptance scenarios]] covers combined balances, lazy resets, calendar boundaries, and restoration.

## Reporting scenarios

These cases apply the allowance contracts to caller actions. Each case starts independently.

| Caller action and state                                                     | Required observation                                                                                                                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A report targets an unknown Feature, then the caller corrects the target    | The invalid call deducts nothing. A later valid call evaluates current allowance.                                                                                   |
| A report targets an eligible Boolean Feature                                | Return success with `consumed: null`; deduct nothing and record no usage.                                                                                           |
| A report targets a Boolean Feature without eligible access                  | Return refusal with `consumed: null`; deduct nothing.                                                                                                               |
| A five-unit report is refused with three available, then a reset grants ten | A later five-unit call succeeds and leaves five.                                                                                                                    |
| Two calls each request seven from ten                                       | One succeeds and one refuses. The remaining balance is three.                                                                                                       |
| A seven-unit report races with replacement from ten units to five           | Report first: preserve its source success and grant five target units. Replacement first: refuse the report. Never combine the old balance with the new assignment. |
| A report result is lost                                                     | Acceptance remains unknown. Do not automatically resubmit; another call can deduct again.                                                                           |
