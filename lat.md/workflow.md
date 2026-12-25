# Workflows

This reference summarizes outcomes. Linked contracts define execution and failure handling.

For a Subscription, read the [[subscription#Assignment, commitment and decision|commercial model]], then both [[subscription#Subscription command decisions|decision matrices]]. Compare [[customer#Customer summaries]] with [[subscription#Billing and allowances|accounting effects]].

See these scenarios for billing outcomes and related activity:

- [[customer#Acceptance scenarios|Customer Save and Delete]]
- [[selectPlan#Start and Change scenarios|Start and Change]], [[selectPlan#Cancellation scenarios|End]], [[selectPlan#Resume scenarios|Resume]], [[selectPlan#Renewal and payment failure scenarios|renewal and payment failure]]
- [[purchase#Purchase scenarios|One-time purchases]]

### Business workflows — \[11]

These rows summarize business workflows within their documented support limits.

| Category           | Workflow                                                                 | Trigger → result                                                                          |
| ------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Customers \[2] | [Save Customer](domain/customer.md#create-or-update-a-customer) | Customer request → accepted public profile |
|                    | [Delete Customer](domain/customer.md#delete-a-customer) | Confirm Stripe cleanup if linked → atomically remove local operational records |
| Catalog \[1]       | [Publish catalog](journeys/publishCatalog.md)                            | `push` → publish offers and report readiness per billing choice |
| Subscriptions \[5] | [Start subscription](domain/subscription.md#new-subscriptions)           | Free Start → immediate activation; paid Start → access only after verified activation |
|                    | [Change Plan](domain/subscription.md#change-a-plan) or [billing cycle](domain/subscription.md#change-the-billing-cycle) | Another Plan → keep eligible access until replacement or cutoff. Same Plan → apply the new cycle at the verified paid-term boundary. |
|                    | [End subscription](domain/subscription.md#cancel-and-move-to-free)       | Verified termination → activate scheduled Free, otherwise the eligible default, if any |
|                    | [Resume subscription](domain/subscription.md#resume)                     | Explicit `resume` → request withdrawal of confirmed End or Change |
|                    | [Renew subscription](domain/subscription.md#renewal-and-payment-failure) | Verified renewal → billing period updated; access follows eligibility                     |
| Purchase \[1] | [One-time Purchase](domain/purchase.md) | New or identified intent → accepted acquisition, permitted continuation or unresolved outcome |
| Allowances \[2]    | [Consume allowance](domain/entitlement.md#report-access-or-usage)        | Usage report → allowance deducted, or request rejected                                    |
|                    | [Reset allowance](domain/entitlement.md#reset-recurring-allowances) | New period → use the current balance. Reads need not persist the reset. |

### Read workflows — \[9]

These workflows inspect state or evaluate access without consuming units.

| Category                 | Workflow                                                             | Trigger → result                                                                          |
| ------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Customers \[2]           | [Get Customer](domain/customer.md#get-a-customer)                    | Public ID → local Customer summary or `null`                                              |
|                          | [List Customers](domain/customer.md#list-customers)                  | Page request → Customer summaries ordered by public ID                                    |
| Allowances \[1]          | [Check Feature access](domain/entitlement.md#check-feature-access)   | Feature and required quantity → access decision without reservation                       |
| Purchases \[2] | [Get purchase](domain/purchase.md#read-purchases) | Customer and Purchase IDs → local terms and acceptance, or `null` if absent |
|                          | [List purchases](domain/purchase.md#read-purchases)                  | Customer → accepted purchases, newest first                                               |
| Financial summaries \[2] | [List invoices](domain/invoice.md#list-invoices)                     | Customer → local invoice summaries                                                        |
| | [List payment methods](domain/customer.md#list-payment-methods) | Customer → observed instruments and default indication |
| Testing \[1]             | [Inspect test clock](interfaces/simulation.md#inspect-the-clock)     | Test Customer → clock state without advancing billing time                                |
| Billing activity \[1]    | [Inspect billing activity and metrics](domain/activity.md#actions)   | Authorized inspection → current billing state, selected activity, and operational metrics |

### Support workflows — \[15]

These rows summarize reviewed support workflows within their documented limits. Similar labels do not establish equivalent capabilities.

| Category                          | Workflow                                                                                                                                                   | Trigger → result                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Installation and storage \[5]     | [Initialize integration](interfaces/cli.md#commands)                                                                                                       | `init` → integration files created; selected missing dependencies installed                    |
|                                   | [Check integration status](interfaces/cli.md#commands)                                                                                                     | `status` → read-only configuration, storage, catalog, and Stripe checks                        |
|                                   | [Apply database migrations](interfaces/cli.md#storage-authorization-and-preview)                                                                           | Authorized Jazz initialization → prepared schema, permissions, and migrations published        |
|                                   | [Initialize runtime](interfaces/runtime.md#runtime-lifetime)                                                                                               | `billing.ready()` or first call → storage ready and billing definitions checked                |
|                                   | [Prepare billing storage](interfaces/cli.md#setup-paths)                                                                                                   | Managed setup or host composition → complete Jazz app prepared for billing                     |
| Customer self-service \[1]        | [Open billing portal](journeys/openCustomerPortal.md)                                                                                                      | Portal request → Stripe portal-session URL returned                                            |
| Provider synchronization \[3]     | [Process webhooks](interfaces/webhook.md)                                                                                                                  | Stripe event → required work complete, no applicable work, or failure reported                  |
| | [Synchronize invoices](domain/invoice.md#synchronize-invoice-observations) | Finalized Invoice observation → best-effort local display |
| | [Observe saved payment methods](domain/customer.md#observe-saved-payment-methods) | Verified snapshots → local instrument and preference observations |
| Event transport and recovery \[2] | [Configure webhook tunnel](interfaces/cli.md#listener-configuration)                                                                                       | `listen` or `listen enable` → collection configured; `listen disable` → disablement results    |
|                                   | [Deliver or replay events](interfaces/webhookDelivery.md#hosted-delivery)                                                                                  | Live delivery, missed replay, or selected retry → signed delivery attempted; result recorded   |
| Testing \[1]                      | [Simulate billing progression](interfaces/simulation.md)                                                                                                   | Test-clock operations → Stripe test clock created or advanced; local billing time updated      |
| Payment continuation \[1]         | [Continue pending payment](domain/subscription.md#pending-payments-and-unknown-outcomes), [one-time purchase](domain/purchase.md#handle-uncertain-payment) | Pending subscription selection or Purchase → same payment continued or current state inspected |
| Local event delivery \[1]         | [Replay test event](interfaces/webhookDelivery.md#local-test-replay)                                                                                       | `replay` → one retrieved test-mode Stripe event signed and delivered to HTTP loopback          |
| Host notifications \[1] | [Notify host handlers](interfaces/webhook.md#when-handlers-run) | Subscription lifecycle or Invoice summary change → best-effort `customer.updated` or `invoice.updated` |
