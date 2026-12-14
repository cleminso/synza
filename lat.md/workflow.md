# Workflows

This reference lists Synza workflows, expected outcomes, and owning contracts.

Linked contracts own execution order, safeguards, branches, and failure handling.

See these scenarios for billing outcomes and related activity:

- [[customer#Acceptance scenarios|Customer Save and Delete]]
- [[selectPlan#Start and Change scenarios|Start and Change]], [[selectPlan#Cancellation scenarios|End]], [[selectPlan#Resume scenarios|Resume]], [[selectPlan#Renewal and payment failure scenarios|renewal and payment failure]]
- [[purchase#Purchase scenarios|One-time purchases]]

### Business workflows — \[11]

These rows summarize business workflows within their documented support limits.

| Category           | Workflow                                                                 | Trigger → result                                                                          |
| ------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Customers \[2]     | [Save customer](domain/customer.md#create-or-update-a-customer)          | Customer request → billing profile created or updated                                     |
|                    | [Delete customer](domain/customer.md#delete-a-customer)                  | Delete request → Stripe customer and operational records removed                          |
| Catalog \[1]       | [Publish catalog](journeys/publishCatalog.md)                            | `push` → features and plans saved; Stripe products and prices synchronized                |
| Subscriptions \[5] | [Start subscription](domain/subscription.md#new-subscriptions)           | Plan selection or default assignment → subscription and access created                    |
|                    | [Change plan](domain/subscription.md#change-a-plan)                      | Different plan selected → change applied now or scheduled                                 |
|                    | [End subscription](domain/subscription.md#cancel-and-move-to-free)       | `cancel` or Free selection → scheduled End; verified termination → eligible Free fallback |
|                    | [Resume subscription](domain/subscription.md#resume)                     | `resume` or current Plan and cycle selected → scheduled End or Change withdrawn           |
|                    | [Renew subscription](domain/subscription.md#renewal-and-payment-failure) | Verified renewal → billing period updated; access follows eligibility                     |
| Purchase \[1]      | [One-time Purchase](domain/purchase.md)                                  | Plan selection → verified purchase and grants accepted, or payment continuation returned  |
| Allowances \[2]    | [Consume allowance](domain/entitlement.md#report-access-or-usage)        | Usage report → allowance deducted, or request rejected                                    |
|                    | [Reset allowance](domain/entitlement.md#reset-recurring-allowances)      | Stale allowance accessed → current-period allowance restored                              |

### Read workflows — \[9]

These workflows inspect state or evaluate access without consuming units.

| Category                 | Workflow                                                             | Trigger → result                                                                          |
| ------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Customers \[2]           | [Get Customer](domain/customer.md#get-a-customer)                    | Public ID → local Customer summary or `null`                                              |
|                          | [List Customers](domain/customer.md#list-customers)                  | Page request → Customer summaries ordered by public ID                                    |
| Allowances \[1]          | [Check Feature access](domain/entitlement.md#check-feature-access)   | Feature and required quantity → access decision without reservation                       |
| Purchases \[2]           | [Get purchase](domain/purchase.md#read-purchases)                    | Customer and purchase IDs → purchase state and known continuation, or `null` if absent    |
|                          | [List purchases](domain/purchase.md#read-purchases)                  | Customer → accepted purchases, newest first                                               |
| Financial summaries \[2] | [List invoices](domain/invoice.md#list-invoices)                     | Customer → local invoice summaries                                                        |
|                          | [List payment methods](domain/paymentMethod.md#list-payment-methods) | Customer → local saved payment methods                                                    |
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
| Provider synchronization \[3]     | [Process webhooks](interfaces/webhook.md)                                                                                                                  | Stripe event → verified and applied without repeated business effects, or failure returned     |
|                                   | [Synchronize payment methods](domain/paymentMethod.md#synchronize-saved-payment-methods)                                                                   | Verified method observation → local billing UI summary updated; detachment preserved           |
|                                   | [Synchronize invoices](domain/invoice.md#synchronize-invoice-observations)                                                                                 | Invoice event or Checkout result → basic invoice display updated on a best-effort basis        |
| Event transport and recovery \[2] | [Configure webhook tunnel](interfaces/cli.md#listener-configuration)                                                                                       | `listen` or `listen enable` → collection configured; `listen disable` → disablement results    |
|                                   | [Deliver or replay events](interfaces/webhookDelivery.md#hosted-delivery)                                                                                  | Live delivery, missed replay, or selected retry → signed delivery attempted; result recorded   |
| Testing \[1]                      | [Simulate billing progression](interfaces/simulation.md)                                                                                                   | Test-clock operations → Stripe test clock created or advanced; local billing time updated      |
| Payment continuation \[1]         | [Continue pending payment](domain/subscription.md#pending-payments-and-unknown-outcomes), [one-time purchase](domain/purchase.md#handle-uncertain-payment) | Pending subscription selection or Purchase → same payment continued or current state inspected |
| Local event delivery \[1]         | [Replay test event](interfaces/webhookDelivery.md#local-test-replay)                                                                                       | `replay` → one retrieved test-mode Stripe event signed and delivered to HTTP loopback          |
| Host notifications \[1]           | [Notify host handlers](interfaces/webhook.md#when-handlers-run)                                                                                            | Accepted subscription lifecycle change → best-effort `customer.updated` notification           |
