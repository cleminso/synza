# Customer lifecycle

Jazz accepts local Customer changes. Stripe work runs outside database retries.

## Contents

[[customer]] owns business outcomes. [[stripe#Customer synchronization]] owns provider requests.

- [Save acceptance](#save-acceptance)
- [Delete acceptance](#delete-acceptance)
- [Verification](#verification)
- [Compatibility and exclusions](#compatibility-and-exclusions)

## Save acceptance

One local acceptance covers Customer uniqueness, profile changes, default occupancy, assignments, and allocations.

Use [[storage#Jazz transaction acceptance|serializable authority acceptance]]. Concurrent Save must not duplicate Customers or defaults. Confirm acceptance before optional [[stripe#Customer synchronization]]; uncertain acceptance is not rollback.

Bind Save to the first existing native Customer it resolves. On conflict retry, return `CONFLICT` if that Customer is missing or replaced. Do not recreate it or modify its replacement.

If Save initially finds no Customer, a retry after a confirmed conflict may use the Customer a competing Save created for the same public ID.

## Delete acceptance

Delete confirms provider cleanup before local deletion. No local transaction spans Stripe work.

1. Resolve the public ID once per call. Bind the call to that native Customer and recorded association. Send no CREATE or profile UPDATE.
2. Confirm deletion or verified absence of the exclusively associated Stripe Customer through the configured client under [[stripe#Integration scope and API version]].
3. Recheck native identity and the recorded association. Accept core/provider record deletion in one local transaction.

Within the call, repeat provider DELETE or GET only for the original association. Never select another Customer by public ID during a retry.

Do not report success on uncertain final acceptance until deletion of the original native Customer is confirmed. A new call cannot identify the previous target after public-ID reuse. [[customer#Delete a Customer]] assigns reuse control to the host.

[[customer#Delete a Customer]] defines concurrency limits, failure outcomes, and retention.

## Verification

Internal checks must protect the [[customer#Acceptance scenarios|caller outcomes]], preserved state, and forbidden effects.

- Concurrent Save and Save versus Delete preserve local uniqueness, occupancy, and consumption.
- After interruption, an unmapped Customer can attempt provider creation again.
- Concurrent creation accepts one association. Competing results cannot replace it or become payment targets.
- Wrong ownership or a deleted native Customer cannot bind an association.
- A lost Stripe DELETE response permits verification of the same Stripe Customer only. Uncertain local acceptance is not success.
- Late notifications cannot recreate a deleted Customer or affect a replacement native identity.

Use real Jazz for acceptance guarantees, named Stripe doubles for local provider checks, and explicit gates for ordering.

## Compatibility and exclusions

Known paid selections retain their selected Customer and provider correlation. New subscription commands require no durable mutation identity.

Provider destination follows the host's [[stripe#Integration scope and API version|store/client pairing]].
