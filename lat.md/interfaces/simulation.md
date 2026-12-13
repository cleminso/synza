# Billing simulation

Create a test Customer, inspect its clock, and advance billing time to test ordinary billing outcomes. Simulation is optional; production billing needs no test clock.

## Contents

Use an isolated test Customer to create, inspect, and advance a clock, then verify the billing result.

- [Before you start](#before-you-start)
- [Create a test Customer](#create-a-test-customer)
- [Inspect the clock](#inspect-the-clock)
- [Advance billing time](#advance-billing-time)
- [Verify the billing result](#verify-the-billing-result)
- [Retry an interrupted advance](#retry-an-interrupted-advance)
- [Acceptance scenarios](#acceptance-scenarios)

## Before you start

Enable simulation explicitly and authorize the trusted host or test runner. Isolate storage and provider resources from production and unrelated fixtures.

Through the configured client, verify non-live mode, Customer ownership, and clock association. Only new test Customer fixtures are supported. Browser clock routes, existing-Customer attachment, and shared clocks are outside scope.

## Create a test Customer

Create and associate its clock under [[stripe#Test clocks]]. Establish local billing time from the verified ready clock before defaults, activation, or allowance anchors.

The Stripe reference defines creation retries, provider limits, expiry, and destructive clock deletion. Local Free allowance tests need no Stripe clock.

## Inspect the clock

Return the clock identity, current time, status, and provider target when available. Reading changes no local billing time, assignments, or balances.

## Advance billing time

Supply one absolute target, not a relative increment. Stripe advances its clock; Synza accepts local billing time only after confirming the original associated clock is ready at exactly that target.

- Preserve accepted billing time until confirmation. Accept or recognize the confirmed target without rewinding accepted state.
- Use accepted Customer billing time for activation, subscription boundaries, cutoffs, allowance resets, and all other billing decisions. Never substitute wall time.
- Overlapping decisions must use a consistent accepted instant. Never combine future provider facts with incompatible earlier local time.
- Keep verification timestamps, signatures, credentials, retry windows, leases, and acceptance waits on operational time. Do not compare different time domains or advance a global runtime clock.
- Use ordinary authenticated [[webhookProcessing|webhook processing]]. Early or delayed notifications must remain safely continuable. Do not wait for webhook completion before permitting processing at accepted billing time.

## Verify the billing result

Check the intended Customer or Subscription outcome. Clock readiness and an unrelated webhook acknowledgment do not prove that local billing effects completed.

Use ordinary [[subscription|lifecycle rules]] and [[stripe#Verification by operation|payment verification]]. Simulation adds no payment method or payment-recovery workflow.

Keep resets lazy under [[entitlement#Reset recurring allowances]]. Advancing time does not eagerly reset balances or grant allowances.

## Retry an interrupted advance

After timeout, lost response, or uncertain local acceptance, inspect the same clock before another advance. Keep the original absolute target available for reentry.

| Observed clock state | Result |
| --- | --- |
| Ready at the requested target | Accept or recognize local time without another provider advance or rewind. |
| Advancing toward that target | Continue observing. Do not accept the target or submit another advance. |
| Ready before the target | The target is unconfirmed. Continue the original advancement only when safe; uncertainty does not prove the earlier request stopped. |
| Conflicting target or unexpected later time | Report conflict. Do not silently adopt that time or rewind state. |
| Provider internal failure | Report failure. Do not replace the Customer or clock automatically. |
| Required evidence unavailable | Preserve uncertainty, the association, and the target. Report no progression success. |

Simulation does not resume automatically after restart or require a new recovery command. Preserve ordinary purchase and webhook continuation.

## Acceptance scenarios

Clock reads and advancement must preserve unrelated billing state and accepted consumption.

| Scenario | Required observation |
| --- | --- |
| Simulation is disabled, unauthorized, live, or targets a foreign Customer or clock | Refuse without changing provider or local billing time. |
| Test Customer creation retries after response loss | SDK retries keep the same clock and parameters. A later call without a saved association can create another Customer. |
| A new fixture establishes defaults or allowances | Use verified initial billing time for activation and anchors, not insertion or operational time. |
| A clock read returns ready or advancing | Return state without changing local time, balances, or assignments. |
| Advancement is incomplete or ready at another time | Preserve accepted local time and follow the continuation rules; report no target confirmation. |
| Stripe reaches the target, but the response or local acceptance result is lost | Inspect the same clock and recognize or accept the original target without another increment or rewind. |
| Billing time differs from operational time | Evaluate billing boundaries consistently without changing operational deadlines or verification timestamps. |
| A notification arrives during advancement or after progression success | Preserve authentication and receipt safety. Continue at a consistent billing instant; readiness alone grants no access. |
| Renewal, scheduled Change, End/Free fallback, or a later Start completes | Observe the specific accepted lifecycle outcome under [[subscription]], including once-only activation and Fresh grants where applicable. |
| The first allowance operation after a reset boundary is a report | Accept reset and deduction consistently without a preceding check. Repeated evaluation preserves consumption. |
| A simulated payment fails or needs authentication | Preserve ordinary payment requirements and actionable continuation. Method updates and clock readiness prove no settlement. |
