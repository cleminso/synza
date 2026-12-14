# Implementation checklist

Choose the capability in scope. The groups show ownership, not implementation order. [Lat](../lat.md/lat.md) defines the required behavior.

## Contents

- [Business capabilities](#business-capabilities)
- [Integration capabilities](#integration-capabilities)
- [Work method](#work-method)

## Business capabilities

### Catalog

- [x] [Declaration validation and identifier inference](../lat.md/domain/catalog.md#validate-declarations)
- [x] [Plan version retention](../lat.md/domain/catalog.md#plan-versions)
  - [Internal operation](../packages/synza/src/catalog/retention.ts). [Term matching](../packages/synza/test/catalog/versions.test.ts) and [Jazz Memory acceptance](../packages/synza/test/catalog/retention.test.ts) cover competing writes and injected response loss with the [core billing fixture](../packages/synza/test/jazz/memory.ts). Durable and Remote storage remain unverified.
- [ ] [Selection of published offers and defaults](../lat.md/domain/catalog.md#purchase-selection)
  - [Internal selection](../packages/synza/src/catalog/selection.ts) and [Jazz Memory tests](../packages/synza/test/catalog/selection.test.ts) cover exact versions and Free defaults. Paid readiness uses supplied accepted mappings. Production Stripe mapping reads remain open.
- [ ] [Publication preview and approval](../lat.md/interfaces/stripe.md#configuration-and-preview)
- [ ] [Free Plan publication](../lat.md/journeys/publishCatalog.md#publish-offers)
  - Retention accepts Free readiness and publication activity together. The host publication path remains open.
- [ ] [Paid Plan publication](../lat.md/interfaces/stripe.md#catalog-publication)
- [ ] [Publication recovery and concurrency](../lat.md/architecture/catalogPublication.md#continuation-and-concurrency)
  - Local version conflicts and uncertain acceptance are covered above. Provider coordination remains open.

### Customers

- [ ] [Creation and updates](../lat.md/domain/customer.md#create-or-update-a-customer)
- [ ] [Free defaults](../lat.md/domain/customer.md#free-defaults)
- [ ] [Stripe synchronization](../lat.md/domain/customer.md#synchronize-with-stripe)
- [ ] [Customer lookup and summaries](../lat.md/domain/customer.md#get-a-customer)
- [ ] [Customer listing](../lat.md/domain/customer.md#list-customers)
- [ ] [Deletion](../lat.md/domain/customer.md#delete-a-customer)

### Subscriptions

- [ ] [Plan selection and occupancy](../lat.md/domain/subscription.md#plan-selection)
- [ ] [Free activation](../lat.md/domain/subscription.md#new-subscriptions)
- [ ] [Paid Start and activation](../lat.md/domain/subscription.md#activation)
- [ ] [Immediate Change](../lat.md/domain/subscription.md#change-a-plan)
- [ ] [Scheduled Change and replacement](../lat.md/domain/subscription.md#replace-a-scheduled-change)
- [ ] [Billing-cycle changes](../lat.md/domain/subscription.md#change-the-billing-cycle)
- [ ] [Cancellation and Free fallback](../lat.md/domain/subscription.md#cancel-and-move-to-free)
- [ ] [Resume](../lat.md/domain/subscription.md#resume)
- [ ] [Renewal and payment failure](../lat.md/domain/subscription.md#renewal-and-payment-failure)
- [ ] [Trial access](../lat.md/domain/subscription.md#trial-access)
- [ ] [Payment continuation](../lat.md/domain/subscription.md#pending-payments-and-unknown-outcomes)
- [ ] [Currency changes](../lat.md/domain/subscription.md#change-currency)

### One-time purchases

- [ ] [Purchase selection](../lat.md/domain/purchase.md#buy-a-plan)
- [ ] [Payment acceptance and grants](../lat.md/domain/purchase.md#accept-payment)
- [ ] [Payment continuation](../lat.md/domain/purchase.md#handle-uncertain-payment)
- [ ] [Purchase lookup and listing](../lat.md/domain/purchase.md#read-purchases)

### Entitlements and usage

- [ ] [Allocation and combined balances](../lat.md/domain/entitlement.md#combine-subscription-and-purchased-units)
- [ ] [Feature access checks](../lat.md/domain/entitlement.md#check-feature-access)
- [ ] [Usage reporting](../lat.md/domain/entitlement.md#report-access-or-usage)
- [ ] [Recurring resets](../lat.md/domain/entitlement.md#reset-recurring-allowances)
- [ ] [Allowance changes across subscription transitions](../lat.md/domain/entitlement.md#handle-subscription-changes)

### Invoices

- [ ] [Invoice synchronization](../lat.md/domain/invoice.md#synchronize-invoice-observations)
- [ ] [Invoice listing](../lat.md/domain/invoice.md#list-invoices)
- [ ] [Payments requiring attention](../lat.md/domain/invoice.md#payment-attention)

### Payment methods

- [ ] [Saved method synchronization and detachment](../lat.md/domain/paymentMethod.md#synchronize-saved-payment-methods)
- [ ] [Payment method listing](../lat.md/domain/paymentMethod.md#list-payment-methods)

### Activity

- [ ] [Activity capture](../lat.md/domain/activity.md#activity-kinds)
  - Verified `catalog.plan_version_published` for Free versions only. See Plan version retention.
- [ ] [Retention after deletion](../lat.md/domain/activity.md#retention-and-deletion)
- [ ] [Activity inspection](../lat.md/domain/activity.md#activity-inspection)
- [ ] [Operational metrics](../lat.md/domain/activity.md#activity-metrics)

## Integration capabilities

### Application setup and runtime

- [ ] [Application configuration and plugin composition](../lat.md/interfaces/runtime.md#plugin-configuration)
- [ ] [Readiness and shutdown](../lat.md/interfaces/runtime.md#runtime-lifetime)
- [ ] [Promise and Effect APIs](../lat.md/interfaces/billingApi.md#execution-surfaces)
- [ ] [Publication through the serving Memory instance](../lat.md/interfaces/runtime.md#catalog-publication-configuration)

### Storage

- [ ] [Synza-managed stores](../lat.md/architecture/storage.md#store-options)
- [ ] [Host-managed Jazz](../lat.md/architecture/storage.md#storage-modes)
- [ ] [Billing data permissions](../lat.md/architecture/authorization.md#native-data-access)
- [ ] [Storage compatibility and upgrades](../lat.md/interfaces/runtime.md#storage-support-and-compatibility)
- [ ] [Jazz transaction acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance)
  - Verified through Plan version retention on Memory, not across billing operations.

### Stripe

- [ ] [Provider configuration](../lat.md/interfaces/stripe.md#integration-scope-and-api-version)
- [ ] [Direct payment and Checkout routing](../lat.md/interfaces/stripe.md#payment-route-selection)
- [ ] [Payment and selection correlation](../lat.md/interfaces/stripe.md#operation-identity-and-correlation)
- [ ] [Provider verification and recovery](../lat.md/interfaces/stripe.md#remote-execution-and-local-acceptance)
- [ ] [Customer billing portal](../lat.md/journeys/openCustomerPortal.md)

### HTTP and browser SDK

- [ ] [Billing routes and client commands](../lat.md/interfaces/billingApi.md#client-commands)
- [ ] [Customer identification and authorization](../lat.md/interfaces/billingApi.md#customer-resolution)
- [ ] [Return destinations](../lat.md/interfaces/billingApi.md#return-destinations)
- [ ] [Error handling across APIs](../lat.md/interfaces/billingApi.md#shared-errors)

### Webhook processing

- [ ] [Delivery verification](../lat.md/architecture/webhookProcessing.md#delivery-verification)
- [ ] [Event routing](../lat.md/interfaces/webhook.md#supported-events)
- [ ] [Receipt claims and recovery](../lat.md/architecture/webhookProcessing.md#processing-protocol)
- [ ] [Host notifications](../lat.md/interfaces/webhook.md#handler-delivery)
- [ ] [Hosted delivery and replay](../lat.md/interfaces/webhookDelivery.md#hosted-delivery)

### CLI

- [ ] [Integration scaffolding](../lat.md/interfaces/cli.md#configuration-and-files)
- [ ] [Host-managed schema generation](../lat.md/interfaces/cli.md#host-managed-generation)
- [ ] [Integration status](../lat.md/interfaces/cli.md#commands)
- [ ] [Storage preparation, migrations, and catalog push](../lat.md/interfaces/cli.md#storage-authorization-and-preview)
- [ ] [Webhook listener configuration](../lat.md/interfaces/cli.md#listener-configuration)
- [ ] [Local test replay](../lat.md/interfaces/webhookDelivery.md#local-test-replay)

### Simulation

- [ ] [Test Customer and clock creation](../lat.md/interfaces/simulation.md#create-a-test-customer)
- [ ] [Clock inspection](../lat.md/interfaces/simulation.md#inspect-the-clock)
- [ ] [Billing time advancement](../lat.md/interfaces/simulation.md#advance-billing-time)
- [ ] [Interrupted advance recovery](../lat.md/interfaces/simulation.md#retry-an-interrupted-advance)

## Work method

Follow the linked contract and [architecture boundaries](../lat.md/architecture/boundaries.md). Identify dependencies for the active capability only. Integrate shared behavior with its first consumer.

Check the box after verification through the intended interface. Link the implementation and evidence once. Distinguish local checks and test doubles from live provider results. Record only concrete blockers or remaining gaps.
