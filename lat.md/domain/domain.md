# Domain

This view defines valid billing relationships, decisions, and outcomes.

## Contents

The topic contracts own business rules.

- [Responsibility map](#responsibility-map)
- [Payment responsibilities](#payment-responsibilities)
- [[customer|Customers]] — Save, local reads, Free defaults, optional provider synchronization, and Delete.
- [[catalog|Plans and Features]] — Define offers, prices, Groups, and defaults; publish and select matching versions.
- [[subscription|Subscriptions]] — [[subscription#Assignment, commitment and decision|Commercial model]], [[subscription#Subscription command decisions|transition matrices]] and [[subscription#Billing and allowances|accounting effects]].
- [[purchase|One-time purchases]] — Acquire a one-time Plan and grant its benefits.
- [Automatic recharge](#automatic-recharge) — Planned capability that uses Purchase.
- [[entitlement|Entitlements and usage]] — Check access, report usage, combine recurring and purchased units, and reset allowances.
- [[invoice|Invoices]] — Observe and list finalized Invoices.
- [[activity|Billing activity]] — Operator inspection, selected activity history, operational metrics, and retention.

## Responsibility map

Use this map to find rule owners. It does not establish implementation progress.

| Responsibility         | Main concepts                                                                         | Action lookup                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Customers | Identity, profile, initial default eligibility, saved payment method observations, reads, removal | [[customer#Contents]] |
| Catalog                | Feature, Plan, Plan version, Group, inclusion terms                                   | [[catalog#Actions]]                                                             |
| Subscriptions | Assignment, commitment, decision and lifecycle | [[subscription#Assignment, commitment and decision]] |
| Purchases | One-time Plan acquisition, payment, continuation, grants and reads | [[purchase#Contents]] |
| Automatic recharge (planned) | Policy evaluation, triggering, recharge intent identity and execution through Purchase | [Automatic recharge](#automatic-recharge) |
| Entitlements and usage | Entitlement, effective access, usage, balance, reset interval                         | [[entitlement#Contents]], [[subscription#Change a Plan#Replacement allowances]] |
| Invoices | Finalized Invoice display and Customer-scoped listing | [[invoice#Contents]] |
| Billing activity       | Current-state inspection, selected occurrences, operational metrics, and retention    | [[activity#Actions]]                                                            |

[[webhook]] routes provider events to these owners. [[stripe#Verification by operation]] defines provider evidence for payment and lifecycle decisions.

## Payment responsibilities

Separate execution, evidence and Customer interaction. A payment requirement belongs to the original Subscription or Purchase. Payment is not a second owner of commercial policy.

| Question | Owner | What the answer proves |
| --- | --- | --- |
| Was the request executed? | Integration | Dispatch or recovery can establish an attempt, not settlement. |
| Was the required payment satisfied? | Integration verifies evidence for the original obligation. | A verified payment does not by itself activate a Subscription. |
| What must the Customer do? | Integration identifies the interaction. The application returns it. | A URL or authentication request tells the Customer how to continue. |
| What does Synza accept? | [[subscription#New subscriptions#Activation]] or [[purchase#Accept payment]] | The owning operation determines the commercial effects. |

## Automatic recharge

Automatic recharge is planned, not implemented. A manual top-up uses [[purchase|Purchase]] directly. An unattended Purchase permits payment without interaction. It does not trigger a recharge.

The host supplies the recharge policy, including thresholds and spending limits, and obtains [[purchase#Host responsibilities|consent]]. Synza will evaluate the policy, trigger the recharge and identify the same recharge intent across retries.

Synza will execute each recharge through [[purchase#Buy a Plan|Purchase]]. Purchase owns Plan acquisition, payment and grants. It does not depend on recharge policy or triggers.

## Related views

Link rules to their execution and integration contracts rather than copying them.

See [[lat.md/journeys/journeys.md|Journeys]] for actor-to-outcome flows, [[lat.md/architecture/architecture.md|Architecture]] for decision ownership and execution guarantees, and [[lat.md/interfaces/interfaces.md|Interfaces]] for requesting or observing outcomes.
