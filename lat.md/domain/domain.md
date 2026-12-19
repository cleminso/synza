# Domain

This view defines valid billing relationships, decisions, and outcomes.

## Contents

The topic contracts own business rules.

- [Responsibility map](#responsibility-map)
- [[customer|Customers]] — Save, local reads, Free defaults, optional provider synchronization, and Delete.
- [[catalog|Plans and Features]] — Define offers, prices, Groups, and defaults; publish and select matching versions.
- [[subscription|Subscriptions]] — Start, renewal, mapped trial access, Change, End/Free fallback, Resume, and payment continuation.
- [[purchase|One-time purchases]] — Plan-based payment and grants, with host-owned licensing and recharge policy.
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
| Purchases              | One-time payment, continuation, grants, purchase reads                                | [[purchase#Contents]]                                                           |
| Entitlements and usage | Entitlement, effective access, usage, balance, reset interval                         | [[entitlement#Contents]], [[subscription#Change a Plan#Replacement allowances]] |
| Invoices | Finalized Invoice display and Customer-scoped listing | [[invoice#Contents]] |
| Billing activity       | Current-state inspection, selected occurrences, operational metrics, and retention    | [[activity#Actions]]                                                            |

[[webhook]] routes provider events to these owners. [[stripe#Verification by operation]] defines provider evidence for payment and lifecycle decisions.

## Related views

Link rules to their execution and integration contracts rather than copying them.

See [[lat.md/journeys/journeys.md|Journeys]] for actor-to-outcome flows, [[lat.md/architecture/architecture.md|Architecture]] for decision ownership and execution guarantees, and [[lat.md/interfaces/interfaces.md|Interfaces]] for requesting or observing outcomes.
