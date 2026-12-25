# Synza glossary

These terms define the billing language used by Synza.

## Table of contents

- [Rules](#rules)
- [Language](#language)
  - [Participants](#participants)
  - [Offerings](#offerings)
  - [Access and allowances](#access-and-allowances)
  - [Consumption](#consumption)
  - [Payments](#payments)
  - [Platform integration](#platform-integration)
  - [Jazz integration](#jazz-integration)

## Rules

- Define meanings, not implementation, responsibilities, or behavior rules. Keep those in separate contracts.
- Use one name per concept and one definition per term.
- Write short definitions in plain language. Use defined terms consistently.
- Add “Distinguish from” only for likely confusion. Use “Avoid” only for a specific naming restriction.
- Keep valid framework terms in their own context. Do not ban them globally.
- Confirm unclear meanings before adding them. Omit empty notes.

## Language

### Participants

**Customer**:
The billing identity for a person or organization.

_Distinguish from_: The customer's record at a payment provider.

**Caller**:
The person or code that sends a request.

_Distinguish from_: Customer, whose billing the request affects.

### Offerings

**Feature**:
A capability that is enabled or measured.

**Plan**:
A Free or paid offer with included Features.

**Plan version**:
One distinct set of commercial terms for a Plan.

**Offer readiness**:
Whether publication has made a Free version or a paid billing choice available for selection.

**Plan feature terms**:
The conditions under which a plan version offers a feature.

**Group**:
A set of Plans with mutually exclusive subscription assignments. One-time purchases are outside this restriction.

**Commercial position**:
The place for one assignment within a Group or for one independent ungrouped Plan.

### Access and allowances

**Subscription**:
A customer's assignment to one exact plan version.

**Entitlement**:
A customer's allocation of a feature.

**Effective access**:
A customer's current access calculated from eligible entitlements.

**Reset interval**:
How often a feature allowance renews.

### Consumption

**Usage**:
Consumed feature units.

**Balance**:
Remaining feature units.

_Avoid_: Using Balance for a monetary amount in Synza's allowance context.

### Payments

**Payment provider**:
An external service that processes payments and manages billing records.

**Billing cycle**:
The interval and count that define how often a charge recurs.

**Invoice**:
A provider-issued billing record.

**Accepted provider payment outcome**:
Verified provider evidence that satisfies the payment requirement for the original operation.

**Continuation**:
Further work on the same identified commercial request.

**Discovery**:
The search for a missing provider resource or relationship.

**Reconciliation**:
Comparison of provider evidence with the original intent and accepted local state to determine the outcome.

**Payment method**:
A payment instrument managed by the provider, such as a card.

**Webhook**:
A notification that a payment provider sends about an event.

**Host handler**:
A host-supplied function that reacts to supported Synza billing changes.

### Platform integration

**Synza platform adapter**:
An integration between Synza and the host application's execution platform.

_Distinguish from_: A Jazz store adapter, which configures database storage.

### Jazz integration

These management terms identify who creates and manages the Jazz instance, not whether its database is shared with the application.

**Synza-managed Jazz**:
A Jazz instance created and managed by Synza.

**Host-managed Jazz**:
A Jazz instance created and managed by the host and supplied to Synza.
