# Customer lifecycle

Local operations rely on [[authorization#Host boundary|stable public IDs]]. Keep financial obligations, provider work and delayed results bound to the original native Customer through retries and acceptance.

## Contents

[[customer]] owns business outcomes. [[stripe#Customer synchronization]] owns provider requests.

- [Save acceptance](#save-acceptance)
- [Provider association](#provider-association)
- [Delete acceptance](#delete-acceptance)
- [Verification](#verification)
- [Compatibility and exclusions](#compatibility-and-exclusions)

## Save acceptance

Accept a unique Customer, initial profile, eligible [[customer#Free defaults]], allocations and required [[storage#Activity acceptance|activity]] together. Repeated or concurrent creation must not duplicate grants, refill allowances or restart resets.

Accept [[customer#Identify HTTP requests|HTTP setup]] independently of the commercial command. Complete any [[webhook#When handlers run|setup dispatch]] before the command reads current state. Bind the command to the original native Customer, not to a snapshot of its assignments.

For an existing Customer, apply the [[customer#Create or update a Customer|profile field rules]] to the current profile. Skip the profile write if no value changes.

Confirm [[storage#Jazz transaction acceptance|local acceptance]] before reporting success or starting provider work that depends on it. An unknown outcome does not imply rollback.

On a confirmed conflict, Save may use a competing creation if it initially found no Customer. If a previously resolved Customer is missing, return `CONFLICT`. Do not recreate it.

## Provider association

Within a provider destination, each native Customer has at most one associated provider Customer and each provider Customer has at most one native owner. No association means unlinked.

Establish exclusive ownership at acceptance for a live native Customer. The association cannot change owners, be replaced or be removed independently of Customer deletion. Only an accepted association can be a financial target.

Supported [[authorization#Native data access|billing workflows]] may rely on these invariants. Refuse ambiguity encountered during resolution. Recheck facts that can change the decision, including continued existence when deletion matters. Association alone never proves [[stripe#Verification by operation|financial attribution]].

## Delete acceptance

Confirm [[stripe#Customer deletion|provider cleanup]] for the original association, if present, before atomically removing local operational records. Never create, update or switch provider targets during cleanup.

If an association wins a race with an unlinked Delete, refuse removal. After uncertain local acceptance, report success only on confirmation of the original native Customer's deletion. See [[customer#Delete a Customer]].

## Verification

Verify [[customer#Acceptance scenarios|caller outcomes]] under competing operations and interrupted provider work.

- Concurrent Save and Save versus Delete preserve local uniqueness, occupancy, and consumption.
- After interruption, an unmapped Customer can attempt provider creation again.
- Concurrent creation accepts one association. Competing results cannot replace it or become payment targets.
- Wrong ownership or a deleted native Customer cannot bind an association.
- A lost Stripe DELETE response permits verification of the same Stripe Customer only. Uncertain local acceptance is not success.
- Late notifications cannot recreate a deleted Customer or affect a replacement native identity.

## Compatibility and exclusions

Known paid selections retain their selected Customer and provider correlation. Callers need no durable Subscription command identity. Apply [[stripe#Remote execution and local acceptance]] to provider retries.

Provider destination follows the host's [[stripe#Integration scope and API version|store/client pairing]].
