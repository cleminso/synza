# Implementation cookbook

Start with what the caller needs to supply and what the result proves. These are defaults, not required stages, files or signatures. [[boundaries#Application composition]] owns the constraints.

## Contents

Use the section that answers the implementation question.

- [Choose the work](#choose-the-work)
- [Pass dependencies](#pass-dependencies)
- [Admit the call](#admit-the-call)
- [Coordinate effects](#coordinate-effects)
- [Expose the result](#expose-the-result)
- [Reference operations](#reference-operations)

## Choose the work

Trace one intent to its outcome. Reuse the existing owner when the decision and failure meaning match. Add a mechanism only for a responsibility it removes from callers or a guarantee the simpler path cannot meet.

Ask what establishes success. Local facts can establish a **local** result. A **remote** result comes from an external operation. A **coordinated** result needs local acceptance of external evidence. One call can combine all three.

Which results can succeed independently? A publication can retain a ready Plan when another fails. A usage deduction cannot partially succeed. Simplify the workflow before individual queries. Reuse facts within a consistency boundary; recheck mutable facts that affect acceptance. Derive [[storage#Billing state|storage needs]] from these decisions.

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

Show the sequence in the owning operation. Prefer returning facts over callbacks unless the callback controls when or where work runs. For example, `evidence.record(tx, accepted)` composes provider writes with grants in the current `billingTransaction` without remote effects. See [[storage#Jazz transaction acceptance]].

When dispatch depends on a confirmed reservation, defer it. Constructing the Effect must start no remote work. Running it must not require the preparation transaction. An Effect return type alone guarantees neither property.

Handle failures where recovery differs. Use `Effect.result` for an independent outcome that must survive other failures, not to turn interruption or defects into ordinary results. Follow [[boundaries#Failures and diagnostics]].

## Expose the result

Keep server-only operations out of the browser registry. Bind them in [createSynza](../packages/synza/src/setup/createSynza.ts). Promise methods derive from Effect methods.

For a [[billingApi#Client commands|browser command]], keep three decisions explicit:

1. In [Contracts](../packages/synza/src/api/commands.ts), specify the HTTP request, trusted input and result. The three type maps derive from this entry.
2. In the same file, register the action and its result check with `defineCommand`. The [browser SDK](../packages/synza/src/api/client.ts) derives methods from this registry. Keep server imports type-only. Exclude `customerId` and server-only choices from browser inputs.
3. In `createSynza`, register the paired operation under the same action. This supplies the HTTP route and the Effect method. Do not add a separate method or route wrapper.

Prefer inferred internal signatures. Annotate deliberate contracts or prevent widening. Preserve provider action and recording failure types, literal results and historical IDs. Free-only selection should not expose paid mapping requirements.

## Reference operations

Follow the production path for the decision in question. The Portal example is a contract, not implementation evidence.

- [Report](../packages/synza/src/entitlement/usage.ts): evaluate and deduct together. Never call `check` first. Compare summaries, Check and Report on the same allocations at reset, exhaustion and concurrent spending of the last unit. See [[allowance#Uncertain acceptance]] before repeating a call.
- [Purchase](../packages/synza/src/purchase/operations.ts): compare new intent, request replay and continuation by Purchase ID across direct, hosted and unattended routes. Commands and [verified deliveries](../packages/stripe/src/purchase/provider.ts) share [acceptance](../packages/synza/src/purchase/acceptance.ts), not payment dispatch.
- [[openCustomerPortal|Customer Portal]] (planned): reuse an accepted association without updating the remote Customer. Each session is independent. Navigation proves no billing change.
- [Catalog publication](../packages/synza/src/catalog/publication.ts): isolate the approval preview from mutation, recheck after approval and preserve individual outcomes. Compare unchanged terms, display changes and a changed billing choice under [[catalogPublication]].
