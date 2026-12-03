# Customers

Customer is Synza's billing identity. The host application chooses whether it represents a person or organization.

## Table of contents

Customer identity, setup, and removal rules are agreed contracts, not implementation evidence.

- [Actions](#actions)
- [Identity](#identity)
- [Public Customer ID](#public-customer-id)
- [Setup and profile](#setup-and-profile)
- [Free defaults](#free-defaults)
- [Removal](#removal)

## Actions

These actions follow the linked contracts. [[billingApi#Interface completion|Billing API]] owns public interface completion and wiring.

| Action | Business result | Owning contract |
| --- | --- | --- |
| Set up or update a Customer | Retain billing identity and apply supplied profile changes. | [[customers#Setup and profile]] |
| Initialize Free defaults | Assign eligible defaults without replacing occupied billing work. | [[customers#Free defaults]] |
| Synchronize the provider Customer | Send accepted local profile details through the bound integration when requested or needed. | [[provider#Customer synchronization]] |
| Read or list Customers | Return accepted local Customer and billing summaries. | [[billingReads#Customer queries]] |
| Remove a Customer | Disable new activity, confirm provider cleanup, then delete owned records. | [[customers#Removal]] |

## Identity

Synza uses Customer without a separate Billing owner entity.

- Subscriptions, entitlements, and payment methods belong to a Customer.
- A provider customer record is distinct from Synza's Customer identity.
- The Caller requests an action. The host controls who may manage the affected Customer's billing.

See [[authorization|Authorization]] for authentication, action authorization, and data permissions.

## Public Customer ID

The host supplies a stable, opaque string as the public `customerId`, unique within one logical billing store.

- The host chooses its person or organization mapping. Synza does not derive it automatically from a login subject or Jazz account UUID.
- A Jazz UUID can be the supplied value; Synza treats it as opaque.
- Linking login identities does not, by itself, change the Customer ID.
- All runtimes sharing that store share the namespace. Separate stores may use the same IDs. There is no implicit person, organization, or tenant namespace; the host prevents collisions.
- Require a non-empty, well-formed Unicode string. Reject unpaired UTF-16 surrogates and Unicode control characters (`General_Category=Cc`), including NUL.
- Compare IDs exactly. Preserve case and whitespace; do not trim or normalize Unicode. No fixed Customer-ID length limit is selected; request and storage limits remain operational constraints.
- IDs are immutable. Synza provides no rename or alias operation. Host identity changes do not transfer billing records; the host maintains any mapping it needs.

[[schema#Core tables#Customer identifiers|Schema]] owns native row representation; [[storage#Customer identifiers|Storage]] owns uniqueness acceptance. [[billingApi#Customer resolution|Billing API]] owns how calls supply or resolve the public ID.

## Setup and profile

Customer setup creates a missing Customer or updates an existing one.

Reject setup while [[customers#Removal|removal]] is in progress. Explicit upsert and automatic HTTP setup follow the same restriction.

- Existing Customers retain their identity and billing records.
- Profile synchronization uses authoritative Customer details supplied by the host. For organization billing, these are the organization's details, not automatically the Caller's profile.
- Omitted or explicitly undefined profile fields preserve existing values. Supplied `email` and `name` strings replace their values; an empty string clears the field. Reject field-level null values.
- Supplied `metadata` is a string-to-string map that replaces the whole map; it is not implicitly merged. An empty map clears local metadata. These rules apply to explicit upsert and identification results.

[[setupCustomer|Set up a customer]] connects these rules to explicit upsert and automatic HTTP setup. [[allowances#Safety requirements|Allowances]] owns allocation preservation.

## Free defaults

Each upsert checks configured Free defaults per group. Verified paid termination also checks the terminated assignment's captured Group, without replacing other billing work.

- A current or scheduled Subscription occupies its group and remains unchanged. Provider payment problems do not, by themselves, free the group.
- An unoccupied group receives its configured Free default unless unresolved billing work conflicts. Ended history does not permanently block a new default assignment.
- Group occupancy does not itself prove payment or access eligibility.
- Default initialization also respects [[subscriptions#Purchase occupancy|logical-Plan occupancy]] across versions and Group changes.
- After verified actual paid termination, initialize an eligible Free default for that Group in the same acceptance transaction. An explicit scheduled target or unresolved billing work still blocks a new default. Ungrouped termination initializes no unrelated defaults.
- A new fallback starts at local acceptance with new allocations and clocks. Do not backdate it to delayed provider termination or restore old default balances.
- Coverage expiry, payment failure, uncertain outcomes, and scheduled cancellation do not trigger fallback. Customer removal never creates defaults.

[[subscriptions|Subscriptions]] owns assignment lifecycle. A new default assignment creates [[allowances#Safety requirements|new allocations]], rather than restoring old balances.

## Removal

Removal disables new local activity, deletes the provider Customer, then deletes local billing records. It does not retain a removed-Customer identity or reserve the public ID.

- Once removal intent is accepted locally, deny new feature access, reports, purchases, and setup for that Customer. Permit authorized history reads, replay of existing report decisions, and removal recovery while those records remain.
- Delete the provider Customer through the [[stripe#Customer lifecycle#Customer removal|integration contract]]. Stripe Customer deletion cancels active subscriptions and prevents new subscriptions for that provider identity.
- Removal guarantees Customer deletion and subscription shutdown, not terminal state for every Checkout Session or schedule, or settlement of every prior effect. It adds no refund or invoice commands.
- Pending purchases and scheduled changes must not reactivate the Customer. [[stripeExecution#Customer removal coordination|Removal coordination]] owns late-notification handling without restoring access.
- Failed or unknown cleanup leaves the Customer disabled and retains recovery evidence. Authorized `deleteCustomer` reentry continues the same removal operation. Synza promises no autonomous removal continuation.
- Complete removal only after required provider cleanup is confirmed and deletion of the local Customer, profile, Subscriptions, Entitlements, report decisions, and Customer-owned provider records is accepted. This deletes billing and replay history, not the shared catalog or unrelated Customers.
- After completion, removal of the absent Customer fails as not found. Later setup with the same public ID creates a new Customer, with new billing identity and no inherited history or replay protection.
- The host owns identity assignment and authorization. Synza does not enforce permanent ID non-reuse or retain a reservation record. Removal provides no restore operation.

[[removeCustomer|Remove a customer]] owns the journey; [[storage#Customer removal acceptance|Storage]] owns local acceptance. Logical deletion does not promise physical erasure from Jazz replicas or provider archives. [[billingApi#Server-only Customer methods|Billing API]] owns the removal result and shared error contract.
