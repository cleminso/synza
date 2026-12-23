# Domain

This view defines valid billing relationships, decisions, and outcomes.

## Contents

The topic contracts own business rules.

- [Responsibility map](#responsibility-map)
- [[customer|Customers]] — Save, local reads, Free defaults, optional provider synchronization, and Delete.
- [[catalog|Plans and Features]] — Define offers, prices, Groups, and defaults; publish and select matching versions.
- [[subscription|Subscriptions]] — Start, renewal, mapped trial access, Change, End/Free fallback, Resume, and payment continuation.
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
| Subscriptions | Exact-version activation (including defaults), eligibility, pending intent, provider correlation | [[subscription#Contents]] |
| Purchases | One-time Plan acquisition, payment, continuation, grants and reads | [[purchase#Contents]] |
| Automatic recharge (planned) | Policy evaluation, triggering, recharge intent identity and execution through Purchase | [Automatic recharge](#automatic-recharge) |
| Entitlements and usage | Entitlement, effective access, usage, balance, reset interval                         | [[entitlement#Contents]], [[subscription#Change a Plan#Replacement allowances]] |
| Invoices | Finalized Invoice display and Customer-scoped listing | [[invoice#Contents]] |
| Billing activity       | Current-state inspection, selected occurrences, operational metrics, and retention    | [[activity#Actions]]                                                            |

[[webhook]] routes provider events to these owners. [[stripe#Verification by operation]] defines provider evidence for payment and lifecycle decisions.

## Automatic recharge

Automatic recharge is planned, not implemented. A manual top-up uses [[purchase|Purchase]] directly. An unattended Purchase permits payment without interaction. It does not trigger a recharge.

The host supplies the recharge policy, including thresholds and spending limits, and obtains [[purchase#Host responsibilities|consent]]. Synza will evaluate the policy, trigger the recharge and identify the same recharge intent across retries.

Synza will execute each recharge through [[purchase#Buy a Plan|Purchase]]. Purchase owns Plan acquisition, payment and grants. It does not depend on recharge policy or triggers.

## Related views

Link rules to their execution and integration contracts rather than copying them.

See [[lat.md/journeys/journeys.md|Journeys]] for actor-to-outcome flows, [[lat.md/architecture/architecture.md|Architecture]] for decision ownership and execution guarantees, and [[lat.md/interfaces/interfaces.md|Interfaces]] for requesting or observing outcomes.
