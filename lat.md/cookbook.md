# Implementation cookbook

Start with the commercial contract. Apply [[boundaries#Commercial representations]] and [[boundaries#Provider coordination]]. The examples show how to meet these constraints, not required files or signatures.

## Contents

Use the section that answers the implementation question.

- [Choose the work](#choose-the-work)
- [Use established values](#use-established-values)
- [Choose a domain operation](#choose-a-domain-operation)
- [Trace a fact across retries](#trace-a-fact-across-retries)
- [Pass dependencies](#pass-dependencies)
- [Admit the call](#admit-the-call)
- [Coordinate effects](#coordinate-effects)
- [Expose the result](#expose-the-result)
- [Review the complete workflow](#review-the-complete-workflow)
- [Reference operations](#reference-operations)

## Choose the work

Trace one intent to its outcome. Reuse the existing owner when the decision and failure meaning match. Add a mechanism only for a responsibility it removes from callers or a guarantee the simpler path cannot meet.

Ask what establishes success. Local facts can establish a **local** result. A **remote** result comes from an external operation. A **coordinated** result needs local acceptance of external evidence. One call can combine all three.

Which results can succeed independently? A publication can retain a ready Plan when another fails. A usage deduction cannot partially succeed. Simplify the workflow before individual queries. Reuse facts within a consistency boundary; recheck mutable facts that affect acceptance. Derive [[storage#Billing state|storage needs]] from these decisions.

## Use established values

Read fields directly. Call a domain operation for business knowledge. Check [[data-model#Commercial values]] before introducing another object.

| Need | Prefer | Avoid |
| --- | --- | --- |
| Read currency | `price.currency` | A forwarding getter |
| Compare billing cycles | `sameCycle(source, target)` | Repeating interval and count checks in each workflow |
| Verify a price | Pass `price` to a function that needs only currency and the payment reference. | Constructing a second price for the verifier |
| Establish relationships | Validate related assignments together when they share an invariant. | Rebuilding the same position for each caller |
| Preserve intent | Use the authorized decision until reservation, then the reserved identity and exact terms. | Repeating selection from the latest Catalog during recovery |
| Send a provider request | Translate the selected price into the provider's request parameters. | Recomputing the authorized transition from the amount |
| Fill a recurring gap | If every consumer needs the price currency, resolve it with the price. | Adding a stored field to avoid a local argument |

## Choose a domain operation

Start with the question a caller must answer. Effect's `Cause.hasFails` and `Cause.findError` answer different questions about the same value. Apply that pattern to Jazz records without assuming a record proves every commercial invariant.

| The caller needs | Prefer | Example |
| --- | --- | --- |
| A stored fact | Direct access | Read `row.id`. A getter adds no guarantee. |
| A property of an established value | A focused comparison or predicate | `matchesRecurringTerms` checks the retained version, currency and cycle. It does not identify the original operation. |
| A guarantee that several callers need | Check at the producer and narrow the existing record | After checking an included Plan version, pass the record with a non-null version. Do not cast away missing data. |
| A relationship | An operation over the relevant records | `resolveChange` checks the source and target together. A valid target row alone cannot prove succession. |
| A decision with several possible effects | The owner's decision operation | Core identifies the paid Change relevant to renewal. Stripe receives the request instead of classifying the scheduled row. |
| A fact absent from any one record | A derived value with a defined lifetime | Purchase terms include the commercial total. Effective allocations include the balance for an accounting instant. |

Do not replace a chain of field checks with a chain of predicates if callers still have to assemble the same business rule. Conversely, do not load a complete agreement to answer a question about one field.

## Trace a fact across retries

Follow one paid Upgrade from selection to recovery. Use [[data-model#Fact lifetimes]] to separate the facts that survive interruption from the checks that must run again.

1. **Select.** Core compares the source and target terms for new work. Preserve the native owner, source, exact target and authorized effect. For existing work, use the retained timing instead of comparing prices again.
2. **Reserve.** Recheck the owner, source and competing commitments in the transaction. Bind new work to the provider execution atomically. A matching reservation found during a retry calls for recovery, not another charge.
3. **Execute or recover.** Dispatch new work only after confirmation. After an uncertain outcome, locate the original adjustment. Core resolves the local relationship. Stripe verifies provider ownership, application and payment.
4. **Accept.** Recheck the commitment and evidence freshness. Commands and deliveries use the same commercial acceptance. A delivery also follows [[webhookProcessing#Receipt and effect acceptance]]. An independently verified restriction can survive incomplete payment evidence without completing the receipt.
5. **Notify.** Report confirmed changes according to [[webhook#Handler execution]], including when a later interaction fails.

The sequence describes responsibilities, not a fixed number of transactions. See [[storage#Jazz transaction acceptance]] for the difference between a confirmed conflict and a lost verdict.

## Pass dependencies

Separate what the caller passes from what the callee needs. `report(ctx, input)` works with `Pick<BillingContext, "db" | "tables" | "plans">` without constructing another object.

- **Application:** Use the initialized context. Capture stable infrastructure when connecting a provider unless the caller selects it. Add an Effect service or Layer only for a specific composition or lifetime need.
- **Request:** Keep transport and identification at the entry point. Pass an authorization capability if the operation can select another action.
- **Operation:** Retain the original target, terms and recovery identity across attempts. A single approval may cover several independent results.
- **Transaction:** Pass `tx` and the facts or capabilities needed for this attempt. Read the decision clock here when a retry needs a fresh instant.

Use a narrower type when it clarifies requirements or preserves inference. Avoid repeating the application structure just to restrict access.

## Admit the call

Use `defineOperation` to decode trusted server arguments. A host callback such as publication approval can use a direct Effect function. Trusted calls bypass HTTP. See [[billingApi#Execution surfaces]].

For browser access, pair the trusted operation with `defineEndpoint` in the owning domain. Resolve [[customer#Identify HTTP requests|Customer setup]] at the HTTP boundary. Pass the accepted Customer to the command. Read current commercial state there and validate the result at the boundary.

Decode once per external boundary. Use decoded values instead of rereading mutable input. Prefer existing Schema checks when they preserve omission, defaults and failure meaning. Validate the identity callback result as a profile, not a request to synchronize it.

Converge when entry differences end. Pass approved destinations instead of competing raw values. Keep one source for each identity, but distinguish the public Customer ID used in diagnostics from the native ID bound to the obligation. Group arguments only if that removes ambiguity or repeated work.

## Coordinate effects

Prefer `Effect.fn` or `Effect.fnUntraced` for reusable generators and `Effect.gen` for inline work. Extract a participant for shared atomic behavior or a substantial independent decision.

Keep execution, recovery and verification together when they serve the same operation. Do not extract a function only to shorten its caller.

Choose the Jazz read by the guarantee, not the row count:

- Use `db.one` or `db.all` for an independent query. Set `{ tier: "remote" }` when the result must come from the authority.
- Use [[storage#Jazz transaction acceptance|a serializable transaction]] when queries need one snapshot or the authority must validate the decision at commit. Read the facts that govern a write through the same `tx`.
- A read cannot reserve state across a provider call. For example, check a [[webhookProcessing#Receipt and effect acceptance|webhook receipt]] before calling Stripe. Recheck it in the transaction that accepts the effects.

| Boundary | Keep together | Keep outside |
| --- | --- | --- |
| Paid reservation | Core commercial checks and writes with the integration's binding | Remote calls and host callbacks |
| Dispatch | Confirmed reservation and original operation identity | Any rejected transaction attempt |
| Verification | The same evidence checks for the same obligation, regardless of entry | Replaying selection or dispatch on delivery |
| Acceptance | Direct calls using one transaction for Core effects and provider records | Notifications and public result mapping |

Use a callback only when it must control where or when work runs. Keep remote effects outside [[storage#Jazz transaction acceptance|transaction retries]].

When dispatch depends on a confirmed reservation, defer it. Constructing the Effect must start no remote work. Running it must not require the preparation transaction. An Effect return type alone guarantees neither property.

Handle failures where recovery differs. Use `Effect.result` for an independent outcome that must survive other failures, not to turn interruption or defects into ordinary results. Follow [[boundaries#Failures and diagnostics]].

## Expose the result

Keep server-only operations out of the browser registry. Bind them in [createSynza](../packages/synza/src/setup/createSynza.ts). Promise methods derive from Effect methods.

For a [[billingApi#Client commands|browser command]], keep three decisions explicit:

1. In [Contracts](../packages/synza/src/api/commands.ts), specify the HTTP request, trusted input and result. The three type maps derive from this entry.
2. In the same file, register the action and its result check with `defineCommand`. The [browser SDK](../packages/synza/src/api/client.ts) derives methods from this registry. Keep server imports type-only. Exclude `customerId` and server-only choices from browser inputs.
3. In `createSynza`, register the paired operation under the same action. This supplies the HTTP route and the Effect method. Do not add a separate method or route wrapper.

Prefer inferred internal signatures. Annotate deliberate contracts or prevent widening. Preserve provider action and recording failure types, literal results and historical IDs. Free-only selection should not expose paid mapping requirements.

## Review the complete workflow

Trace the approved design across packages and affected callers. For [[anatomy#Subscription workflows]], compare the paths below. Apply the relevant checks to other operations.

| Trace | Evidence to show |
| --- | --- |
| New command and competing selection | Who authorizes the effect, which facts survive a retry and why only confirmed work can dispatch |
| Definitive refusal versus uncertain execution | Which matching reservation can be released and which original identity remains available for verification |
| Command versus delivery | Where both paths use the same acceptance and prevent stale writes, duplicate grants and repeated Activity |
| Acceptance conflict versus lost verdict | Which local work can retry without repeating provider work, and why a missing verdict cannot prove rollback |
| Accepted change followed by interaction failure | Where notification survives the later failure |
| Before versus after | Which decisions, conversions and handoffs disappeared? Reject a simplification if a consumer must reconstruct the removed responsibility. |

Classify repeated work before removing it:

| Work | Review question |
| --- | --- |
| Composition | Did reservation establish a new identity? Pairing that row with an already selected price does not recreate the price. |
| Projection | Does the destination require another shape, as a public summary or provider request does? |
| Verification | Is the integration checking external evidence against a local claim? Matching provider terms is not another commercial selection. |
| Recovery | Is the original fact being read from retained records after interruption, or selected again from current policy? |
| Revalidation | Could an intervening write change the decision? Reuse the rule, not an obsolete result. |
| Reconstruction or repeated policy | Does another caller derive the same fact from the same evidence under the same authority? Fix the producer or give the rule one owner. |

Compare complete paths with equivalent inputs. Report what disappeared, what moved, what remains and what was added. Name the failure each retained check prevents. Separate changes in caller knowledge from measured reads, writes, transaction attempts and provider requests. Moving code alone proves neither simplification nor lower cost.

## Reference operations

Follow the production path for the decision in question.

- [Report](../packages/synza/src/entitlement/usage.ts): evaluate and deduct together. Never call `check` first. Compare summaries, Check and Report on the same allocations at reset, exhaustion and concurrent spending of the last unit. See [[allowance#Uncertain acceptance]] before repeating a call.
- [Purchase](../packages/synza/src/purchase/operations.ts): compare new intent, request replay and continuation by Purchase ID across direct, hosted and unattended routes. Commands and [verified deliveries](../packages/stripe/src/purchase/provider.ts) share [acceptance](../packages/synza/src/purchase/acceptance.ts), not payment dispatch.
- [[openCustomerPortal|Customer Portal]]: reuse an accepted association without updating the remote Customer. Each session is independent. Navigation proves no billing change.
- [Catalog publication](../packages/synza/src/catalog/publication.ts): isolate the approval preview from mutation, recheck after approval and preserve individual outcomes. Compare unchanged terms, display changes and a changed billing choice under [[catalogPublication]].
