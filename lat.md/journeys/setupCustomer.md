# Set up a customer

Customer setup establishes local billing identity and agreed defaults. It can run inside an authorized billing action without a separate client setup call.

## Table of contents

The setup rules and local acceptance guarantees are agreed targets, not implementation evidence.

- [Triggers](#triggers)
- [Execution flow](#execution-flow)
- [Failure boundaries](#failure-boundaries)

## Triggers

The two [[billingApi#Client commands|client commands]] identify and upsert the Customer as needed. Trusted hosts can also request setup through `upsertCustomer`.

Explicit upsert can request [[billingApi#Server-only Customer methods|optional provider synchronization]]. Ordinary HTTP setup does not implicitly enable that option; the requested billing action can independently need provider work.

This requires no separate client method or transaction stage. [[customers#Setup and profile|Customers]] owns profile and default policy; [[authorization#Host boundary|Authorization]] covers Customer writes and the requested billing action.

## Execution flow

Ensure the required Customer state without prescribing function boundaries or a separate setup transaction.

- Create or update the Customer under the [[storage#Customer identifiers|identifier uniqueness contract]]. An existing Customer may need no changes.
- Reject setup for a Customer with accepted [[customers#Removal|removal intent]], before profile changes, Free defaults, or provider synchronization.
- Apply the [[customers#Setup and profile|profile replacement rules]] and ensure [[customers#Free defaults|eligible Free defaults]] on every upsert.
- Preserve [[allowances#Safety requirements|existing allocation and consumption state]], including under repeated or concurrent setup.
- Accept related local changes together under the [[storage#Customer setup acceptance|atomic acceptance contract]]. No separate setup transaction is required.
- If explicit upsert requested provider synchronization, invoke the [[provider#Customer synchronization|bound integration]] after local acceptance.
- On successful completion, return accepted local Customer state. Optional synchronization does not make local and remote work one transaction.

If setup shares an enclosing transaction, local acceptance means acceptance of that transaction. Optional provider work follows that acceptance.

## Failure boundaries

Jazz and the payment provider do not share an atomic transaction.

[[storage#Customer setup acceptance|Storage]] owns local rejection and uncertain acceptance. Confirm local acceptance before starting optional provider synchronization; do not treat an uncertain local outcome as a confirmed setup.

After local acceptance:

- Confirmed provider failure leaves accepted local profile and default changes intact. Report the provider failure, not normal completion of the requested synchronization.
- An unknown provider outcome also leaves local setup accepted. Do not claim that no provider Customer was created or that local changes rolled back. Follow [[provider#Customer synchronization|provider reconciliation obligations]].

[[billingApi#Interface completion|Billing API]] completes failure encoding. These rules do not prescribe a dedicated setup journal or a provider retry mechanism.
