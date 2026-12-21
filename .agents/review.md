# Review a Synza change

Start with the guarantee the caller needs. Trace the normal workflow, then the failure paths. Use only the questions that apply to the change. [Lat](../lat.md/lat.md) defines behavior. [Traits](README.md) guide implementation.

## Contents

- [Code organization](#code-organization)
- [Domain modeling](#domain-modeling)
- [Architecture and boundaries](#architecture-and-boundaries)
- [TypeScript and inference](#typescript-and-inference)
- [Effect](#effect)
- [Error modeling](#error-modeling)
- [Transactions and consistency](#transactions-and-consistency)
- [Payments and providers](#payments-and-providers)
- [Recovery and idempotency](#recovery-and-idempotency)
- [Security and configuration](#security-and-configuration)
- [Testing](#testing)
- [Simplification and review](#simplification-and-review)

## Code organization

- Does the [file opening](traits/explain-file-purpose.md) identify the [decision it owns](traits/organize-by-business-responsibility.md)?
- Can you [follow the workflow](traits/order-code-top-down.md) before reading its helpers?

## Domain modeling

- Do [names](traits/name-domain-decisions.md) match the [domain contract](../lat.md/domain/domain.md#responsibility-map)?
- Can you distinguish a requested change from an observed fact and an accepted outcome? Can the [state model](traits/model-exclusive-phases-as-variants.md) represent contradictory outcomes?

## Architecture and boundaries

- Which [layer](../lat.md/architecture/boundaries.md#execution-layers) owns the decision? Do trusted calls and HTTP routes use the same billing rules?
- Can you follow the [execution order](traits/keep-workflow-ownership-explicit.md) across modules without tracing callbacks?
- Does the [provider](../lat.md/architecture/boundaries.md#provider-coordination) supply evidence or decide what Synza grants?

## TypeScript and inference

- What does [Quick Info](../AGENTS.md#testing) show at the import, call and inferred result?
- Do [signatures](traits/keep-signatures-precise.md) preserve literal results and expose only the failures and dependencies of that operation?

## Effect

- Which [decisions are pure](traits/keep-predicates-pure.md)? Where does I/O start?
- Does the operation use [decoded values](traits/use-decoded-values.md)? Can a native Effect API simplify it without changing failure or interruption behavior?

## Error modeling

- Which [failures](traits/preserve-failure-meaning.md) require different caller actions? Does each carry the [facts needed to recover](traits/carry-typed-recovery-context.md)?
- Where are errors [translated](traits/translate-errors-at-the-boundary.md)? What can a caller see in the serialized error?

## Transactions and consistency

- What can change between verification and [acceptance](../lat.md/architecture/storage.md#jazz-transaction-acceptance)? Which facts must the transaction recheck?
- Which [writes must succeed together](../lat.md/architecture/storage.md#acceptance-composition)? Could a transaction retry repeat a remote request?

## Payments and providers

- What [links the payment](../lat.md/interfaces/stripe.md#operation-identity-and-correlation) to this Customer and operation?
- Does [verification](../lat.md/interfaces/stripe.md#verification-by-operation) compare provider evidence with the captured terms? How does it distinguish a malformed response from a failed request?

## Recovery and idempotency

- After an [uncertain payment](../lat.md/domain/purchase.md#handle-uncertain-payment), how does a retry find the original operation instead of charging again?
- What prevents a duplicate grant if a retry and a [webhook](../lat.md/interfaces/webhook.md#duplicates-ordering-and-retries) arrive together?

## Security and configuration

- What does the [host authorize](../lat.md/architecture/authorization.md)? Which inputs must be checked before a write or provider request?
- Are [return destinations](../lat.md/interfaces/billingApi.md#return-destinations) approved under the current policy, including when a link is reused?

## Testing

- Which [test](../AGENTS.md#testing) fails if the guarantee breaks? Does it check both the result and forbidden side effects?
- Which [boundaries are fake](traits/fake-effect-boundary-services.md)? What remains unverified?

## Simplification and review

- Which [invariant](traits/group-guards-by-invariant.md) does each guard establish? Which facts need a fresh check? Can you see the [decision phases](traits/space-control-flow-by-phase.md)?
- Apply the [necessity test](../AGENTS.md#execution-simplicity). Which existing operation could do this work? What breaks if you remove the added mechanism?
- Can the failure occur under supported conditions? What evidence establishes its reachability? Does the correction protect an approved guarantee or accommodate a hypothetical scenario?
- Can a reader follow the decision without extra indirection? Which reads, writes or requests can you avoid?
- Before recommending removal, what evidence distinguishes an approved future use from speculation?
- Which callers share the changed path? What evidence supports each finding in the [complete diff](../AGENTS.md#design-and-code)?
