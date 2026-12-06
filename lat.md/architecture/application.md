# Application composition

This document defines application contracts. The closed ownership rework ledger records historical replacement evidence. Written guarantees are not runtime proof.

## Contents

Read the composition rules, then the operation acceptance cases.

- [Scope and owners](#scope-and-owners)
- [Application capabilities](#application-capabilities)
- [Dependencies and lifetime](#dependencies-and-lifetime)
- [Explicit knowledge](#explicit-knowledge)
- [Models and consumer contracts](#models-and-consumer-contracts)
- [Provider interfaces](#provider-interfaces)
- [Operation locality](#operation-locality)
- [Acceptance composition](#acceptance-composition)
- [Errors and recovery](#errors-and-recovery)
- [Operation cases](#operation-cases)
- [Compatibility and replacement](#compatibility-and-replacement)
- [Verification evidence](#verification-evidence)
- [Design approval](#design-approval)

## Scope and owners

Organize the application around complete operations. File size and helper count are not design criteria. Separate meaning, knowledge, execution, and acceptance.

[[boundaries]] owns responsibility assignments. [[provider]] owns integration obligations. [[storage]] owns Jazz acceptance. Internal composition must preserve those billing guarantees.

| Owner | Internal responsibility |
| --- | --- |
| Core | Commercial terms, Customer lifecycle, occupancy, captured intent, assignments, accounting, replay, and complete core acceptance. |
| Adapter | Resource mappings, supported execution, provider requests, evidence verification, recovery, observations, and incoming work. |
| Effect composition | Dependencies, failures, scopes, interruption, and bounded execution policies. No second billing store or workflow engine. |
| Entry points | Adapt authorized inputs and results to the same operations. HTTP automatic setup remains distinct from trusted calls. |

Core has no provider SDK types, credentials, request recipes, or notification variants. A future provider must establish the same billing claims, not imitate Stripe resources. No other integration or multi-provider routing is included.

## Application capabilities

Services may own cohesive application behavior, not only infrastructure. Their methods are complete operations. Models and transaction-local acceptance remain independent of these services.

| Capability | Complete behavior |
| --- | --- |
| Subscription selection | Select or continue captured intent, confirm acceptance, recover uncertain results, and dispatch applicable notifications. |
| Allowance operations | Check access and report usage, including maintenance, replay, and receipt reconciliation. |
| Customer lifecycle | Setup/defaults, the explicit synchronization sequence, and removal. |
| Catalog publication | Preview and publish through a separate publication lifetime. Provider-specific recovery remains adapter-owned. |
| Billing queries | Customer summaries and financial observations, including contract-required lazy maintenance. |
| Lifecycle notifications | Read-only enrichment and best-effort host callbacks after acceptance. |

These capability groups do not require separate files or one Context service per row. Group methods by shared guarantees and dependencies. Portal orchestration uses Customer facts and return policy; its external work need not be bundled into Customer lifecycle.

[Selection](../../packages/synza/src/subscriptions/select.ts) and [allowance operations](../../packages/synza/src/allowances/report.ts) own execution and acceptance confirmation. [Core completion](../../packages/synza/src/subscriptions/complete.ts) stages the complete core change in its supplied transaction.

Construct dependencies in this direction:

```text
Application operations -> focused adapter capabilities
Adapter execution -> core fact readers and transaction-local completion
Core completion -> model rules, staging, and transaction-local occupancy facts
Lifecycle notifications -> read-only summaries and accepted-local observations
Public facades -> application operations and admission
```

Core completion must not depend on subscription selection. External occupancy readers must not depend on provider execution. Provider synchronization reads accepted Customer facts, not Customer setup. These separations prevent construction cycles.

Callbacks must not call general Customer queries that perform maintenance. Share a read-only subscription projection instead. Do not resolve cycles through lazy service lookup, mutable registration, or calls back into configured methods.

## Dependencies and lifetime

Acquire stable dependencies in one scope and pass them directly to operations. Keep invocation facts, evidence, sampled instants, identities, and transactions explicit.

- Use Context or Layer for actual dependency provision and acquisition, not forwarding completed operation closures.
- Keep provider capabilities focused: execution, external occupancy, Customer work, publication, and accepted-local observations.
- Keep current Customer, current transaction, and mutable purchase progress out of singleton services.
- Initialize database, provider capabilities, and policy once. Returned operations call them directly without a service-lookup round trip.
- Preserve caller fibers, tracing, cancellation, and ambient execution context. Do not capture the whole startup context.
- Use one scoped construction path. Effect creation uses the caller's scope; Promise creation owns a scope and executes the same bound Effects.
- Preserve admission, drainage, and release order under [[setup#Integration configuration and lifecycle#Synza lifecycle]]. Do not add another runtime lifetime.

Instance dependencies may contain configuration and client factories. Request-bound clients, sender guards, evidence, and execution-time Clock access stay within the operation. Do not freeze caller execution context during startup.

Provider processing calls canonical operations and acceptance functions, not the configured facade or admission gate. Callback composition uses read-only summaries, not configured methods. These dependencies must remain acyclic.

CLI generation loads definitions without storage or processing. Publication owns a separate short-lived storage scope. Replay remains adapter-specific.

## Explicit knowledge

Validated values carry the claim established by validation. Raw rows remain storage representations, not universal application models.

| Fact interpretation | Meaning |
| --- | --- |
| Free or recurring terms | Complete commercial terms, without partial paid-field combinations. |
| Source billing facts | Unbound or bound; future intent is absent, present, or unknown. Unknown is not absent. |
| Allocation state | Boolean, uninitialized metered, or a metered period with current-period consumption. |
| Action-specific evidence | A claim tied to the captured Customer, purchase, source, target terms, and relevant period. |

Keep business outcome, pending provider action, sender safety, verification, and accepted progress separate. Do not combine them into one workflow status.

Keep accepted assignment facts separate from time-relative display, occupancy, and access decisions. Coverage expiry does not release occupancy. A future cutoff does not mean access has already ended.

Decoders reject invalid combinations; they do not silently repair them. Pure decisions use supplied facts. Orchestration samples time and generates identities. Reports sample their decision instant inside each transaction attempt.

Name omission, preservation, replacement, and clearing at adaptation boundaries. Undefined, null, and empty collections are not interchangeable.

Stripe source-phase handling illustrates this separation:

| Illustrative adapter value | Claim |
| --- | --- |
| Supported source phase | The phase matches captured bindings and contains settings the adapter can preserve. |
| Frozen schedule request | The original encoded inputs support execution and reentry. Preserve existing stored encoding and field presence. |
| Confirmed future terms | Provider evidence establishes the intended future terms for core completion. |

These describe claims, not required named types, persisted records, or files. Reentry uses frozen inputs; it does not recapture mutable provider settings.

## Models and consumer contracts

Design reusable billing meaning separately from storage and transport. Future consumers are design references, not new packages or required deployment structures.

| Model or contract | Owner and purpose |
| --- | --- |
| Stored rows | Jazz schema, nullable fields, defaults, references, and retained request encoding. Preserve the existing representation. |
| Validated internal facts | Complete commercial terms, captured intent, allocation state, and action-specific evidence. Decode only the facts needed by the operation. |
| Time-relative decisions | Display phase, occupancy, access, and earning at a supplied instant. Do not store derived tags as another authority. |
| Application contracts | Inputs, outcomes, failures, prerequisites, and acceptance guarantees of reusable operations. No HTTP request, MCP tool, or UI state is required. |
| Consumer contracts | Boundary decoding, safe result/error encoding, and presentation. Preserve current public contracts; design future ones only when requested. |

For example, free/recurring terms interpret existing nullable pricing columns; captured selection interprets retained purchase fields; allocation states interpret existing accounting fields. Public summaries are projections, not these internal models.

Reuse a Schema where its meaning is the same. Do not force storage rows, commands, evidence, and public summaries into one schema. Shape validation does not establish ownership, settlement, eligibility, or freshness.

Each consumer chooses and authorizes its permitted operations under [[authorization#Host boundary]]. Shared operations still validate inputs, enforce billing invariants, and preserve identity/replay. A typed or branded request does not grant authorization.

HTTP automatic setup remains an explicit entry-point sequence, not a hidden prerequisite added to trusted selection. New consumers may later reuse operations locally or through a server API without copying billing policy.

The [Effect Worker Mono reference](https://github.com/backpine/effect-worker-mono/tree/a24ad4dd0df54469f3ff3ec82fb67682d1407f2c) demonstrates shared operations over supplied services. Its database and deployment layout is not a Synza requirement.

## Provider interfaces

Core selects the billing change. Adapters establish feasibility and external facts. An unsupported change must not become another billing outcome.

Separate three responsibilities:

1. Check execution support without writes or provider calls.
2. Stage adapter linkage in the same transaction as core admission.
3. Continue the admitted identity after confirmed acceptance.

`checkSupport` consumes the selected transition; `admitOperation` checks credentials and idempotent linkage for new or unresolved work. Providers return the source-facts union directly. Core completion owns purchase reads and writes.

Resolve retained identity before current feasibility checks. Reentry must not replace captured work because configuration or policy changed.

Completion receives action-specific claims, not raw resources, `paid: true`, or instructions to activate. Core derives timing, accounting, and outcome from retained intent.

`completePurchase` accepts an action-specific evidence union. `completeAssignmentLifecycle` accepts verified changes to an existing assignment without inventing a purchase. Both are named integration APIs under `synza/subscription`.

Normalize claims about destination, Customer, captured change, exact terms, required settlement, service period, and source effects. Keep provider resource identities and execution fences inside the adapter.

Adapters are trusted integration code. A tagged or branded value does not prove verification. The verifier, bindings, and transaction-local checks establish the claim.

## Operation locality

Keep load, decision, execution, and acceptance visible in the operation. Shared code hides repeated guarantees, not another interpretation of the operation.

- Direct creation and Checkout are routes of paid start. They share activation and replay rules but retain their different resource and sender checks.
- Each provider operation constructs typed SDK parameters from immutable bindings and frozen inputs. Do not erase those types into a generic request body and interpret them again.
- Core completion validates the paid replacement decision once. Assignment staging retains current eligibility, coverage, occupancy, and successor checks.
- Source preparation retains its accepted native binding. Reuse acquired evidence within that phase; reentry or an invalidated fence can require fresh acquisition.
- All mutable subscription actions share immutable admitted requests under [[stripeExecution#Subscription change coordination#Upgrade request execution]]. No sender-stop checkpoint chooses retirement or billing outcomes.
- Clearance acceptance returns the next observation fence after confirmed acceptance. Do not pass that fence through a callback-mutated store wrapper.
- Keep applied terms separate from settlement. Keep receipt ownership separate from provider sender safety.
- Upgrade owns release, cancellation clearance, card configuration, and payment-gated execution. Shared leaves verify facts or stage transaction-local writes; they do not choose the next step.
- Command and notification paths share upgrade verification and transaction-local acceptance. Only authorized command continuation can send the upgrade.

[[stripeExecution#Completion and recovery]] owns request identity, original execution proof, and retirement. [[storage#Jazz transaction acceptance]] owns transaction confirmation and conflict handling.

## Acceptance composition

A complete core acceptance operation stages the whole core billing change. Its return value is staged until the enclosing Jazz transaction confirms acceptance.

For provider-led completion, the adapter may own the enclosing transaction:

1. Recheck adapter ownership, immutable request identity, monotonic progress, source/intent/observation freshness, and any receipt claim.
2. Call core completion with normalized evidence.
3. Persist related provider facts using the core result.
4. Complete related observations or receipts in that same transaction.

Core completion rereads removal, captured intent, source/successor, occupancy, timing, and eligibility. It stages applicable assignment, allowance, and purchase-outcome changes together. The adapter does not assemble these writes into its own billing policy.

Transaction-local contributions neither open another transaction nor call providers. Provider preparation stays outside database conflict retries. [[storage#Jazz transaction acceptance]] owns confirmation, conflict classification, and uncertain outcomes.

[[provider#Customer removal capability]] retains its specific database-only cleanup contribution. It is not a universal callback protocol.

Commands, notifications, and maintenance can share verification and acceptance without sharing permission to initiate provider mutations.

## Errors and recovery

Core completion and incoming-work recovery use operation-owned tagged failures. Public boundaries retain existing error contracts. Native storage failures remain intact until their owning boundary classifies them.

| Channel | Meaning |
| --- | --- |
| Result | Outcomes defined as values by their contracts: report success/refusal, pending work, and required interaction. |
| Typed failure | An actionable distinction needed to handle a failed operation or recover its original work. |
| Effect Cause | Typed failures, defects, interruption, and combined execution/cleanup failures without losing their separate meanings. |

Use small `Data.TaggedError` types for private failures unless runtime Schema validation or encoding is needed. Reuse native failures until their owner can classify them. Do not add a wrapper per helper or a system-wide `BillingError` hierarchy.

The [Jazz error adapter](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/effect/errors.ts) is the small reference: distinct operational and write-rejection tags, one translator, and retained native details. Its diagnostic messages are not safe public messages.

Preserve these internal distinctions until recovery finishes:

| Failure evidence | Required handling distinction |
| --- | --- |
| Confirmed Jazz rejection | Retain native identity and code. Only confirmed conflict codes permit database reevaluation under [[storage#Jazz transaction acceptance]]. |
| Uncertain Jazz acceptance | Reconcile the original acceptance identity. Absence of evidence does not establish rejection. |
| Unknown provider execution | Preserve original action identity and request evidence. Provider resend remains action-specific. |
| Unavailable provider evidence | The required claim was not established. Do not mistake this for uncertain local completion. |
| Changed intent, unsupported change, or invalid facts | Preserve the operation-specific refusal/failure required by the owning contract. Do not classify every tagged value as a storage error. |

Illustrative internal tags are `AcceptanceUnknown`, `ProviderExecutionUnknown`, and `ProviderEvidenceUnavailable`. They are not new public codes. Error fields contain only facts the handler cannot already obtain from retained operation context; they do not copy frozen request bodies.

Do not add universal retryable, rollback, or resend-safe flags. Permission to retry depends on the failed boundary, retained identity, evidence, and sender safety. Provider rejection rules also depend on the action and earlier attempts.

For example, unavailable webhook evidence can permit recording a blocked attempt. Uncertain atomic completion must not be overwritten by a failure record. Both can map to public `OUTCOME_UNKNOWN` after internal recovery decisions.

Map typed failures at supported host boundaries, not through repeated helper mappings. Keep required failure codes and safe messages under [[billingApi#Shared errors]]. Historical helper projections and arbitrary-tag classifiers are not compatibility obligations. HTTP status belongs to transport.

Configured billing surfaces retain `SynzaError`. Required cross-package operations keep useful typed distinctions until recovery. The inbox classifies native uncertain acceptance before mapping known domain refusals; incomplete evidence does not become uncertain completion.

Keep private diagnostic causes out of public payloads. Logs and traces use explicit safe classifications, not arbitrary messages, payloads, stacks, or serialized causes. Inspect or safely report combined Causes before the Promise rejection projection loses their structure.

Preserve the primary failure and any cleanup failure. Do not relabel interruption or defects as business refusals. Best-effort callback handling remains governed by [[appEvents#Dispatch and failures]]; accepted billing does not become a failed operation because its callback failed.

## Operation cases

The matrices assign acceptance and recovery to complete operations. Owning topics retain the billing rules. No common workflow template replaces these different boundaries.

Every invariant read uses the supplied transaction. Remote provider work and callbacks stay outside database-conflict retries. Confirmed conflict repeats database decisions; uncertain acceptance requires the original recovery identity.

### Customer and catalog acceptance

Core owns local billing changes. Adapters verify external facts and may compose related provider writes in the same transaction.

| Operation | Facts and transaction-local rechecks | Atomic group or boundary | Uncertain outcome |
| --- | --- | --- | --- |
| Customer setup/profile | Public/native identity, normalized field changes, removal, and complete default occupancy. | Customer create/patch plus new default assignments and allocations. Notify newly assigned defaults before optional synchronization. | Reconcile the same identity, profile, removal state, and attempted default IDs. |
| Default initialization | Ready Free terms, retained Plan/Group identities, assignments, purchases, and external occupancy. | New assignments and allocations in the caller's setup or termination transaction. Never reset occupied work. | Inherits the enclosing operation's recovery identity. |
| Provider Customer creation | Accepted core Customer, original creation, destination, and exclusive association. | Adapter accepts creation context before send; completion binds the association and clears that original creation together. | Recover original creation; never infer permission to recreate from absence. |
| Provider profile update | Current accepted full profile, association ownership, and owned metadata keys. | Accept metadata-key ownership before send. Remote update is best-effort, not atomic with setup. | Keep accepted setup. Later explicit synchronization sends the current profile; no durable UPDATE lock or equality cache. |
| Customer removal | Accepted native Customer/removal ID; scoped cleanup proof. Recheck association, destination, exclusivity, and orphan work. | Accept disablement first. Final core/provider deletion shares one transaction; preserve shared records. | Reuse the removal ID and repeat scoped cleanup after evidence loss. Reconcile final acceptance against the original native row. |
| Catalog evaluation/preview | Valid declarations, retained Feature meaning, commercial terms, current versions, and mapping observations. | No catalog reservation or provider mutation. Initialization can apply migrations; preview does not reserve publication. | Preview grants no permission to replace unfinished work. Publication revalidates. |
| Version retention | Retained Feature identity/kind, latest exact terms, and inclusion comparison. | Feature/version/inclusion retention and permitted name changes. Retention is not readiness. | Preserve accepted versions and original publication work. |
| Publication/readiness | Original claim, destination, exact mapped terms, and complete resulting default set. | Separate claim, provider checkpoints, and requested readiness acceptance. Publication is not one atomic transaction. | Retain claim/progress; missing mapping does not authorize fresh creation. |
| Publication reconciliation | Original claim/phase/context, stopped publisher, verified resource terms, and unchanged mappings. | Adapter mapping checkpoint and original claim/action clearance. No readiness acceptance or provider mutation. | Missing recovery context can remain blocked under the Catalog exception. |

[[storage#Customer setup acceptance]], [[storage#Customer removal acceptance]], [[publishCatalog]], and [[stripeExecution#Completion and recovery#Catalog recovery limits]] own these guarantees.

### Subscription acceptance

Core completion derives billing consequences from retained intent. Provider confirmation, local scheduling, and target activation are separate facts.

| Operation | Facts and transaction-local rechecks | Atomic group or boundary | Uncertain outcome |
| --- | --- | --- | --- |
| Paid admission | Retained key first; active Customer, exact source/target, support, occupancy, and Group conflicts. | Captured purchase identity/timing plus required adapter linkage. Confirm before provider creation; no access granted. | Retain the original key. Unknown admission does not permit another purchase. |
| Free selection/no-op | Retained intent or eligible Free target, removal, readiness, occupancy, and successor. | Admission, assignment/allowance changes, and outcome. No-op/replay preserves accounting. | Reconcile the retained operation; terminal replay does not audit historical source eligibility. |
| Resume/clearance | Current assigned Plan, original request execution, verified clearance, and no later conflicting intent. | Clear confirmed future-purchase pointer, observations, and clearance progress together. Retain source assignment/accounting identity; no restoration. | Continue original actions. Do not restore cleared intent after a later payment failure. |
| Schedule replacement | Captured target/boundary, confirmed future terms, prior future purchase, immutable request, and observation fences. | Replace source's confirmed future-purchase pointer and accept related purchase/provider facts. No target assignment, source end, or target access. | Reuse original boundary and frozen inputs. Quarantine affected activation if replacement crosses the boundary unresolved. |
| Initial paid activation | Captured change, qualifying payment, applied exact terms, current service, removal, occupancy, and evidence fences. | Assignment/allowances, purchase outcome, and applicable financial/provider records. | Retain original purchase. Pending or interaction grants no access. |
| Upgrade | Original prepared source/payment context, confirmed prerequisites, intended target settlement, and applied terms. | Complete activation group plus original correlation and immutable-request retirement. Pending can retain correlation without access; verified closure accepts no activation. | Recover the original upgrade; do not create another payment obligation. |
| Cross-currency replacement | Target settlement/terms before source cancellation; confirmed original source cutoff and current eligibility. | Replacement, Fresh allowances, outcome, and relevant target/source observations. | Unknown cancellation remains pending without target access. No automatic compensation or unrelated-intent clearance. |
| Scheduled activation | Boundary reached, current target terms/payment or Free-target cancellation evidence, confirmed future purchase, pending replacements, and freshness fences. | Source end, new target assignment/Fresh allowances, purchase activation outcome, and applicable provider/financial records. | No pre-boundary acceptance. Activation starts at acceptance, without backdating; replay retains that instant. |
| Existing coverage | Exact assignment, qualifying service, applicable terms, cutoff, ownership, revisions, and current-time checks. | Reconcile old accounting, accept coverage/accounting changes, and compose observations/queued completion. Preserve assignment, anchor, consumption, and report history. | Reverify the same assignment. Historical settlement can update finances without restoring access. |
| Cancellation/reversal/termination | Exact-assignment lifecycle evidence, supported terms, source owner, competing intent, cutoff, and observation fences. | Applicable lifecycle/accounting effects, observations, eligible termination defaults, and receipt completion. | Retain assignment/event identity. Coverage expiry alone does not create defaults; reversal cannot clear competing selections. |
| Portal | Existing active Customer, authorized return destination, and verified association/session ownership. | Association recovery follows Customer rules. Session issuance is invocation-local, not purchase acceptance. | Association recovery retains its identity; an unknown session result is not success. |

[[storage#Purchase admission]], [[subscriptions#Scheduled activation]], [[subscriptions#Prospective coverage restoration]], and [[provider#Verification and uncertain outcomes]] own the core guarantees. [[stripe#Subscription operations]] owns Stripe mechanisms.

Newly accepted lifecycle changes attempt their contract-defined callback after acceptance, outside retries. Admission, no-op/replay, financial refresh, and accounting maintenance do not invent lifecycle callbacks.

### Accounting and incoming work

Read maintenance, lasting report decisions, and incoming-work ownership require different acceptance groups.

| Operation | Facts and transaction-local rechecks | Atomic group or boundary | Uncertain outcome |
| --- | --- | --- | --- |
| Allowance check/maintenance | Customer, known Feature, eligibility, valid accounting, and sampled instant. | Due maintenance and the accepted snapshot. No reservation or consumption; removal denies access. | No retained consumption decision is invented. |
| Report/replay | Resolve receipt before eligibility. New intent checks removal, metered Feature, allocation state, and decision time inside each attempt. | Renewal, full deductions or refusal, and lasting receipt together. | Reconcile original Customer/attempt/Feature/amount. Missing receipt does not prove rollback. Replay never consumes again. |
| Customer/financial reads | Scoped identity, relevant facts, ownership, and filtering/pagination. | Customer summaries and lazy maintenance share acceptance. Financial summaries use accepted-local observations only. | No setup or remote refresh. Removal suppresses allowance maintenance. |
| Webhook receipt | Admitted lifecycle, verified signature/version/destination, supported input, duplicate identity, and immutable unfinished work. | Durable work before acknowledgment where the notification contract requires a receipt. | Do not acknowledge uncertain receipt or create a replacement event. |
| Claim/failure | Eligible status, token, lease/budget, and original candidate token across conflict retries. | Claim/status/count together; failure records its reason and clears ownership together. | Lease expiry permits replacement, not proof of stopped execution. Unknown persistence is not compensation. |
| Completion/maintenance | Current claim, immutable input, original operation, and action-specific evidence/fences. | Core effects, applicable provider/observation records, and processed status/work clearance. | Never record failure over uncertain completion. Maintenance is read-only remotely, sends no callbacks, and does not take over active processing. |

[[storage#Report acceptance]], [[allowances#Report decision time]], [[allowances#Report identity and replay]], and [[stripeExecution#Processing and recovery decisions]] own these rules.

### Resource and callback boundaries

Resource release and callback delivery are not billing transactions.

| Operation | Boundary |
| --- | --- |
| Startup/cleanup | Validate, acquire, establish readiness/discovery, then admit. Close admission and claims, drain work, then release owned infrastructure. Preserve startup/cleanup Causes; supplied Jazz stays open. |
| Callback delivery | Independent read-only enrichment; named handler then catch-all with separate failure handling. No maintenance, provider refresh, durable delivery, billing retry, or undo. Noncompletion can delay drainage. |

[[setup#Integration configuration and lifecycle#Synza lifecycle]] and [[appEvents#Dispatch and failures]] own these boundaries.

Unknown provider execution and uncertain Jazz acceptance remain distinct. Mutable subscription request retirement requires original execution proof and monotonic accepted progress, not sender completion. Purchase creation keeps inputs invocation-local; repeated calls recover verified original resources.

## Compatibility and replacement

Keep one canonical policy and acceptance implementation. Compatibility facades adapt public interfaces; they do not preserve an independent old execution path.

Preserve the main host billing API, declaration/configuration inference, supported failure meanings, Promise/Effect execution, HTTP/client behavior, and CLI behavior. Incidental helper exports and transitive assembly records are not host compatibility requirements.

[[schema]] and [[stripeSchema]] own representation. Purchase creation uses captured core intent and native provider result bindings. Mutable changes retain their pending request groups and reconstruction rules.

This execution rework targets fresh stores. No continuation of replaced execution is required. [[schema#Representation status]] owns migration retention. Within this implementation, reentry preserves original request parameters, cutoffs, native original/current resource IDs, required phase checkpoints, and replay evidence.

[[stripeExecution#Completion and recovery|Stripe execution]] owns payment-request dispatch and resource recovery.

Required cross-package completion and fact readers use named package interfaces. Core owns purchase persistence; providers supply source/request facts. Keep supplied-transaction semantics without historical helper facades or hidden transactions.

New cross-package code uses canonical named package exports under [[setup#Integration configuration and lifecycle#Package-integration interfaces]]. It does not import another package's source or depend on legacy behavioral adapters.

Declaration factories retain one brand/registration authority and shared loaded graph. Public facades re-export the same factories and validator. CLI preserves cross-entry declaration identity, not only structural equality.

Existing provider-shaped public summaries remain compatibility projections, not internal policy inputs. Do not fabricate fields for an uninvestigated provider.

The [closed replacement inventory](../../todo.md/closed/synzaRework.md) records the ownership rework's baseline map and validation evidence. It does not prescribe future paths or implementation scope.

## Verification evidence

This evidence covers the earlier operation-owned rework, not the future-intent and all-mutation request redesign. No completion is claimed for that redesign. Memory Jazz, SQLite restart, and live-provider results remain separate evidence classes.

- `pnpm check` passes formatting, generated-app freshness, compiler checks, strict Effect diagnostics, lint, and Lat validation. Effect reports no errors or warnings; advisory messages remain.
- `pnpm exec vitest run --maxWorkers=2` passes 183 tests in 32 files.
- `pnpm --filter @synza/cli build` and `node packages/cli/dist/index.mjs --help` verify the affected CLI build and Node module loading.
- Independent reviewers inspected the complete billing boundary and test assertions. They used supplied Git provenance and validation results because their shell access was unavailable.
- [Runtime checks](../../packages/synza/test/runtime/boundary.test.ts) cover caller Clock, borrowed storage, admission drainage, close, and failure-safe cleanup.
- [Subscription operations](../../packages/stripe/test/subscriptions/operations.test.ts) cover exact activation timing, original request/invoice recovery, unpaid-source refusal, future changes, and unknown source cancellation without target access.
- [Reconciliation](../../packages/stripe/test/subscriptions/reconciliation.test.ts) covers renewal/lifecycle and schedule release without inferred source termination.
- [Signed work](../../packages/stripe/test/webhooks/operations.test.ts) and [inbox acceptance](../../packages/stripe/test/webhooks/inbox.test.ts) cover retained correlation, claims, atomic completion, and distinct failure evidence.
- [SQLite reopen](../../packages/stripe/test/support/restart.test.ts) covers durable receipt discovery after an orderly close and reopen. It does not prove process-crash durability.

[[minimalityAudit#Implementation results]] records the second refactor's measured reductions, ownership changes, and review status.

Provider HTTP doubles exercise local orchestration, not live Stripe. Live-provider runs, browser end-to-end behavior, and process-crash durability were not verified. The storage model and acquisition-registry behavior are unchanged.

## Design approval

The ownership rework's approval does not authorize later refactors or contract changes. Apply these gates to separately approved work.

- Confirm that resource names in [[provider#Verification and uncertain outcomes]] express unchanged semantic guarantees; keep Stripe-specific verification in [[stripe]].
- Specify action-specific evidence, freshness checks, complete write groups, and reentry for every operation family.
- Check application contracts and the acyclic capability graph before fixing method groups, Context tags, or physical module paths.
- Trace failure, recovery, cleanup, safe diagnostics, and public projection for every execution surface. Internal error names do not authorize public error changes.
- Preserve existing helper behavior and the single declaration authority.
- Keep prototype signatures and target paths distinguishable from implemented APIs.
- Follow the approved testing instruction in `AGENTS.md` and keep validation claims separate from implementation.
