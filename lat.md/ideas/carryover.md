# Carryover

Carryover lets unused allowance units survive renewal. It is unsupported and deferred.

This idea is outside the current implementation scope and is not a feature commitment or design blocker.

An offer could promise accumulated value, such as subscription credits that remain available across reset periods. Uneven usage alone does not require carryover. Separately purchased prepaid credits are a different need.

Questions to resolve before selecting a contract:

- Which concrete offer needs rollover? Why is a larger quota insufficient?
- How many units survive renewal, and for how long?
- Does the price cover the additional usage?
- What happens after Plan replacement, cancellation, or loss of eligibility?
- Which units are consumed first?
- How do retries and reconciliation avoid lost or duplicated units?

Reconsider carryover only for a concrete rollover offer. No carryover contract or implementation is selected. Current [[allowances#Renewal|renewal and replacement rules]] remain unchanged.
