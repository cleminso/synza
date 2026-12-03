# Stripe execution

This contract assigns coordination and recovery responsibilities across Stripe and Jazz. It selects internal queued webhook processing, not a complete implementation.

## Table of contents

Read the execution boundaries before choosing mechanisms.

- [Publication coordination](#publication-coordination)
- [Completion and recovery](#completion-and-recovery)
  - [Catalog recovery limits](#catalog-recovery-limits)
- [Subscription change coordination](#subscription-change-coordination)
- [Operator reconciliation](#operator-reconciliation)
- [Customer removal coordination](#customer-removal-coordination)
- [Processing and recovery decisions](#processing-and-recovery-decisions)
- [Implementation work](#implementation-work)

## Publication coordination

Coordinate shared Product work at billing scope + Stripe destination + logical Plan, across exact versions, before sending that work.

Accept a non-expiring ownership claim on the version mapping before sending Product work. Check all mappings for the logical Plan in the same serializable transaction. A competing publisher stops instead of writing. This covers creation and name-only updates. A claim protects the dependent Price work too. No cross-run queue, dispatch order, or latest-name guarantee is implied.

[[stripe#Catalog publication|Stripe publication]] owns Product-before-Price sequencing, matching terms, and accepted readiness. [[catalog#Purchase version selection|Catalog]] owns which ready version is current.

[[stripeExecution#Completion and recovery#Catalog recovery limits|Catalog recovery limits]] defines best-effort context capture. [[stripeSchema#Stripe tables#Publication recovery data|Stripe schema]] owns its representation.

## Completion and recovery

Match each completion to its original request. Distinguish confirmed failure from missing evidence and unknown execution.

- Each existing owner has at most one pending provider action. Keep only facts that cannot be derived from immutable bindings or accepted progress. Subscription actions retain retry origin, not persisted API/recipe guards. Customer and Catalog actions use the narrower rules below.
- Derive the method, route, constants, and correlation metadata from the action and frozen bindings. Safe same-key retries across calls reconstruct identical parameters. Current return URLs or provider phase observations cannot replace frozen subscription inputs.
- Match completion by original request identity. An old completion must not replace, clear, or restore its successor's pending work.
- Derive each purchase action key as `synza:purchase:v1:<purchaseId>:<actionKind>`. Use the internal purchase UUID in lowercase, not the public purchase key. Each purchase has at most one action of each kind. Retries keep that action's key.
- Accept retained-request changes atomically with related local state under [[storage#Jazz transaction acceptance|Jazz acceptance]].
- Retain sufficient original subscription input while an action is unfinished or an SDK sender remains active, including after business acceptance. Retire verified, stopped subscription prerequisites atomically with monotonic accepted progress. Customer completion follows the narrower rules below.
- Promote verified fixed subscription correlation to [[stripeSchema#Stripe tables#Subscription linkage|native operation groups]] atomically with the related checkpoint. Accepted readers use those groups, not permanent compact transport JSON.
- Clear subscription pending action state only after required native facts are durable and its sender has stopped. Retire a prerequisite before admitting its next dependent mutation. Customer successful-response completion follows the narrower rule below.
- Provider request-step retention is separate from [[purchases#Retention and closure|purchase-key replay retention]]. Compaction must preserve stable purchase identity, exact target and source correlation, and terminal replay evidence.
- A timeout or expired retry window does not resolve an outcome or permit removal of needed evidence. No fixed entry cap or expiry is selected.
- Missing local mapping or lost request context does not establish noncreation. Publication may remain blocked pending manual reconciliation.

[[stripeSchema#Stripe tables#Retained request context|Stripe schema]] owns request encoding. [[storage#Jazz transaction acceptance|Jazz acceptance]] owns local conflict handling. [[stripe#Remote execution and local acceptance|Stripe]] owns provider retry semantics and uncertainty examples. [[allowances#Report identity and replay|Usage replay]] remains separate from delivery deduplication.

Current-state-only purchase verification requires proof that the original sender cannot still change the observed state. Check this proof before provider reads and recheck it at local acceptance. Causally verified original execution can waive a redundant SDK-stop gate; a result binding alone cannot.

A same-key retry alone does not prove completion. Require a successful correlated result or sufficient proof of original execution. A stopped SDK sender and matching reversible GET state are insufficient. Keep the purchase action blocked without this evidence.

A successful correlated result is a response to the retained request or its same-key retry. Verify its destination, resource identity, and required effect. A verified Stripe event proves original execution only when its request key identifies the retained action and its immutable snapshot establishes the required effect on the bound resource. Mutable metadata alone is not execution proof.

Apply each action's [[stripe#Subscription operations|provider verification rules]]. Immutable terminal resource facts are sufficient only where those rules permit them. Execution or terminal-state evidence does not replace required terms, payment, or local eligibility checks.

Causal verification can permit subscription business acceptance before the SDK sender stops. It does not permit deleting that sender's retained request. Absence can imply completed transport only where enforced write and deletion invariants establish that fact.

Restart does not distinguish a dead sender from a suspended sender. Synza adds no automatic takeover or elapsed-time proof. Missing sender-stop evidence keeps unsafe continuation blocked; this is a recovery limit, not proof of provider failure.

Subscription sender state uses one nullable UUID revision. Each sender-state change changes the revision, so an active/stopped/active cycle cannot pass an old read fence. Unresolved Customer CREATE uses a stopped Boolean fenced by its original request token. Neither needs a sender-stop timestamp.

Verified Customer creation accepts the native association and clears that same creation request in one completion transaction. A correlated successful response needs no separate SDK-sender-stop marker before this completion. Fence completion by the original request token; never clear a successor. Unknown creation retains its required evidence.

Customer profile UPDATE follows [[stripe#Customer lifecycle|best-effort synchronization]] without durable request or sender state. This exception does not change subscription sender coordination or original CREATE recovery.

Accepted upgrade and cross-currency readers use native correlation rather than frozen wire bodies. Keep a schedule's temporary source-phase snapshot only while its update remains retryable. Enforce action retirement at its owning acceptance boundary, not through a generic pruner, history table, expiry policy, or new public API.

Derive subscription reads and request destinations from the retained Stripe Customer association's immutable account and mode, not current configuration or copied operation columns. Keep the association through cleanup. Preserve original invoice, schedule, and source-cancellation bindings independently of mutable observations; later observations cannot replace them.

Derive pending verification from native result bindings and accepted progress, not a stored action outcome. Derive Product and Price from the verified exact-version mapping. Resolve source operation, item, and Price from the unique accepted source owner and its immutable applied terms.

### Catalog recovery limits

Catalog publication context is recorded best-effort. Product and Price calls require no mandatory pre-call Jazz acceptance of that context.

See [[stripe#Remote execution and local acceptance#Agreed rule|Catalog retry rules]] for cutoff and duplicate-creation limits.

This exception does not change shared Product coordination, accepted verified mappings before purchase readiness, payment verification, or captured Checkout terms.

A crash can lose context that was not retained. Automatic recovery across restart is not guaranteed. Manual reconciliation may be inconclusive and leave publication blocked. Missing evidence establishes neither noncreation nor confirmed failure.

Stop the former publisher before reconciling its claim. Derive the original request identity from the claim and Product or Price phase. Verify destination and expected terms on the observed Stripe resource before accepting its mapping checkpoint and releasing the claim. Reconciliation sends no Stripe write and does not mark the version ready. Missing evidence keeps the claim blocked.

For an unknown Product or Price creation outcome, establish the original result before starting a new create operation.

Successful Product acceptance clears that pending phase and retains the native Product mapping. No separate pending result or outcome is needed.

This recovery example starts with a paid Plan version that is not purchase-ready:

1. Accept the Product mapping and clear its pending phase.
2. Send the dependent Price request and lose its response.
3. Stop the publisher and reconcile the observed Price against the claim-derived Price request identity and captured terms.

Accept the Price mapping only if the evidence establishes that original result. The Product mapping alone proves neither Price creation nor noncreation. Otherwise keep the claim blocked and the version unready. Later publication sends no replacement create.

Retain available facts until no longer needed to classify or recover the outcome. [[stripeSchema#Stripe tables#Publication recovery data|Stripe schema]] inventories their representation; it does not impose another persistence gate.

[[stripe#Remote execution and local acceptance|Stripe retry rules]] require the original context for unresolved retries. [[stripeExecution#Processing and recovery decisions|Processing and recovery decisions]] owns the recovery entry point.

## Subscription change coordination

[[stripe#Subscription operations#Future intent and upgrade conflicts|Stripe change mappings]] own provider sequencing. Synza coordinates cleanup and the dependent change under one purchase. Conversions and eligible upgrades require no separate host resume call.

[[storage#Purchase admission|Purchase admission]] confirms local identity and occupancy before provider creation. Different keys cannot bypass logical-Plan occupancy or unresolved Group conflicts.

Admission fixes the source assignment and exact target. First verified preparation fixes only the source facts required by the action.

Accept preparation before purchase provider mutations, including cleanup, card configuration, cancellation, schedule work, Checkout, or direct Subscription creation. Reentry preserves the original action-specific binding. Customer removal does not require purchase preparation.

For new paid creation, retain the selected action before sending. Reconstruct its request from captured terms and frozen inputs under [[stripe#Subscription operations|route and card selection]].

- Resume keeps its original source assignment and derives item and Price from the unique accepted source owner. It verifies current clearance without old-period equality.
- Scheduling and paid-to-Free retain the original verified boundary.
- Direct paid-target replacement retains the existing schedule and boundary, with a new captured target and purchase identity.
- Upgrade retains the original source monetary context, period, and invoice. Derive its proration second as `floor(firstAttemptAt / 1000)` when admitting the upgrade action after cleanup. Validate that instant within the prepared source period. An interval change establishes a separate target period under [[stripe#Payment coverage evidence|invoice verification]].
- Cross-currency replacement retains the source boundary and separately verifies target payment.

First preparation after renewal may use the new period where the action needs one. Keep prepared invoice, period, and anchor facts where required; do not copy immutable source-owner identities. Read-only consumers validate relevant native facts, not an entire retry body. Retryable schedule updates keep their frozen source phase until safe retirement.

Do not revalidate constants built from the action and immutable bindings. Keep ownership, snapshot, retained-input, and provider-evidence checks. Validate frozen schedule inputs under [[stripeSchema#Stripe tables#Retained request context]].

Missing or conflicting preparation blocks dependent mutations. Do not reconstruct the admission-period history from invoices or completed receipts. Delayed coverage verification uses the [[stripe#Payment coverage evidence|original paid invoice and complete provider lines]], not signed periods.

Resume, one-call conversions, and eligible upgrades confirm withdrawal of future intent before dependent work. Retain confirmed release and cancellation-clearance progress separately from payment until local acceptance and sender-safe retirement. An early-accepted future target must not prevent resume while its source is still effective before the boundary.

Accept local future-intent changes only after provider cleanup is confirmed. Interrupted work must not restore cleared intent or blindly repeat cleanup. Failed upgrade payment leaves the source renewing normally.

Completed prerequisite progress never moves backward. On reentry, verify the completed prerequisite's current state or report a conflict. An old operation must not clear a later external cancellation, configuration change, or schedule by sending that prerequisite again.

Retire each verified, stopped prerequisite and its wire inputs atomically with this progress. Do not replace supported automatic recovery with an operator-only blocked path. Exceptional uncertainty can require operator reconciliation; eventual completion is not promised.

No transaction spans provider cleanup, payment, and local acceptance. A failed prerequisite blocks the dependent change; an unknown prerequisite requires reconciliation. Match delayed completions to their original step, including when cleanup succeeded but payment or local acceptance did not.

[[stripe#Subscription operations#Same-Plan resume|Resume verification]] can use sufficient returned Stripe state. Additional provider reads serve missing, conflicting, or unknown evidence, not a mandatory post-mutation fetch. Preserve pending-operation identity; a new key cannot replace unresolved work.

[[subscriptions#Cross-currency replacement|Cross-currency replacement]] rejects conflicting future work instead of clearing it. Retain the new target subscription, verified terms and settlement, and confirmed source period-end cancellation separately. Payment alone does not permit local replacement; unknown cancellation remains pending under the original operation.

## Operator reconciliation

An authorized operator uses retained facts to establish permitted outcomes. Reconciliation can remain blocked when evidence or an acceptance path is missing.

Trusted maintenance can reconcile one retained receipt. It adds no Customer-facing recovery route, force-complete command, or generic retry framework. Operator authority does not replace consent, execution evidence, or billing acceptance rules.

1. Identify the logical store, internal Customer, Stripe account and mode, purchase and public key, exact source and target, and result assignments. Inspect original action identities, frozen inputs, retry origin, resource bindings, accepted progress, and sender revision. For queued work, also inspect the receipt, blocked reason, attempt budget, and current claim.
2. Establish sender safety where the action requires it. Use retained sender-stop proof or verified termination of the relevant execution. Restart, lease expiry, elapsed time, or a manual marker edit is not proof. A stopped sender does not establish the provider outcome. Prevent competing receipt workers from accepting stale local effects as well.
3. Obtain scoped provider evidence through existing Stripe Dashboard or CLI inspection. Resolve exact retained Checkout, Subscription, schedule, and invoice identities; retrieve complete relevant collections. Preserve original request correlation. Missing events or empty searches do not establish failure.
4. Classify the operation using the table below. Check accepted local state first, including an uncertain prior commit. Verify payment, terms, and current local eligibility separately from original execution.
5. Use an available acceptance path. Recheck Customer/removal identity, source and successor, retained action, sender revision, and receipt ownership. Accept related billing effects atomically. For queued work, complete the receipt in that transaction only after its own work is resolved.
6. If evidence or tooling is insufficient, preserve the blocked state and record the specific missing proof or unavailable path. Do not reset budgets, delete retained input, change captured intent, or clear occupancy to permit another purchase.

| Classification | Permitted result |
| --- | --- |
| Already accepted | Replay the retained outcome. Do not repeat provider work, activation, or allocations. |
| Safely continuable | Continue the original supported operation with unchanged capture and authorization. Provider resends require original key, identical parameters, sender safety, and an eligible retry window. |
| Verified terminal closure | Apply the owning closure rule and retain its reason and replay evidence. Release occupancy only through accepted closure. Closure does not assert that no charge occurred. |
| Superseded or conflicting | Prevent stale effects and preserve the successor. This classification alone permits neither completion nor occupancy release. |
| Unknown | Keep work blocked. Matching reversible GET state, mutable metadata, or a timeout does not prove original execution. |

A correlated successful response or verified original event can establish execution under [[stripeExecution#Completion and recovery|the evidence rules]]. Current resource observations establish only the claims their provider verification permits. Neither replaces payment verification or local fences.

Reuse existing tools within their actual scope:

- Existing `subscribe` reentry can continue an eligible supported purchase with its original key. It is not a force-reconcile command and does not resolve arbitrary blocked receipts.
- `reconcileCatalogRequest` verifies a stopped publication's original result and accepts a fenced mapping checkpoint. It performs no Stripe mutation and cannot resolve subscriptions.
- Reuse authorized `jazz-tools inspect schema`, `get`, `query`, and `history` for retained-record inspection. The Inspector's raw write commands do not run Synza's billing verification or acceptance rules; do not use them to repair outcomes, sender markers, or processing status.
- Stripe redelivery and processor restart do not reset blocked receipt status or an exhausted budget. The development delivery-retry command is not implemented and is not a production recovery tool.

`@synza/stripe` and its `/effect` surface expose `reconcileWebhookEvent(options, input)` for one retained receipt. The trusted host supplies Jazz, generated tables, and Stripe credentials. It does not start a processor or expose an HTTP billing route.

Input identifies the receipt row, original event, Stripe account and mode, and expected attempt count. The command checks receipt identity atomically. Before claiming blocked work, it also checks the expected attempt count. A completed matching receipt returns `processed` without decoding cleared work. Pending or processing work conflicts; this invocation does not take over an active or expired worker.

Each explicit invocation can accept one maintenance claim, including after automatic exhaustion. Increment the retained attempt count; never reset it. The expected count fences repeated or competing invocations. A maintenance claim uses a fresh token and the existing read-only consumers. It sends no Stripe mutation and changes no captured purchase intent.

Maintenance admits only invoice, saved-method, paid-invoice, upgrade, schedule, and lifecycle verification. It dispatches no host callbacks. Unfinished Checkout-completion receipts conflict before claiming: their normal consumer can continue source cancellation. Preserve their blocked state, input, and attempt count. Normal processor and original purchase reentry keep their existing capabilities.

Return `processed` only after confirmed atomic completion. Return `blocked` with its retained reason after confirmed processing failure. Uncertain claim or completion acceptance fails as an unknown outcome; do not compensate or automatically repeat it. Existing evidence and sender rules still apply.

This is partial receipt recovery, not general purchase reconciliation. Purchases without usable receipt evidence can remain blocked. Missing evidence, unsupported original outcomes, and unavailable acceptance paths remain blockers.

Purchase resolution and receipt completion are separate claims. Resolving one does not automatically establish the other. Retained unfinished upgrades and currency replacements require original evidence. Restored execution does not permit changed capture, blind repetition, or erasure of effects.

Do not backdate new target activation, grant twice, rewrite accepted reports, or change an accepted outcome. Refunds and other financial compensation remain host-managed. Any provider-side corrective mutation needs its own authorization and must be reverified locally; a Dashboard edit alone is not Synza acceptance.

## Customer removal coordination

[[customers#Removal|Customer removal]] owns disablement and final local deletion. Authorized `deleteCustomer` reentry owns continuation; no autonomous removal is promised.

Durably accept core `removalId` before provider deletion. New local activity must observe this restriction. Late purchase completions cannot activate coverage or Free defaults.

[[stripe#Customer lifecycle#Customer removal|Stripe removal]] owns association verification, creation recovery, and direct Customer deletion. These exceptions do not change normal purchase recovery or clearance.

[[provider#Customer removal capability|The removal capability]] returns a database-only callback. [[storage#Customer removal acceptance|Storage]] owns its final checks and atomic deletion. Failed or unknown deletion leaves the Customer disabled under the same `removalId`, with its association retained. After a crash, repeat scoped idempotent DELETE or GET.

For a known bound Customer with removal in progress, complete nonterminal notifications as receipt-only no-ops. Atomically check claim ownership, durable input, native Customer ownership, destination, and `removalId` before receipt completion. Do not send Stripe DELETE, activate, update projections, close purchases, or prune requests.

An unknown Customer or missing association is not proof of removal. Ambiguous ownership or a wrong destination remains blocked. Preserve `invoice.deleted` and `payment_method.detached` terminal receipt facts under [[stripeNotifications|Stripe notifications]]; they are not nonterminal no-ops.

No removed-public-ID reservation remains. Delayed work must not bind or change a replacement Customer with the same public ID.

[[customers#Removal|Customers]] owns the deletion guarantee and its financial and remote-resource limits.

Customer removal does not delete shared webhook records. Their [[stripeExecution#Processing and recovery decisions|retention contract]] preserves duplicate-processing evidence independently of Customer-owned replay history.

## Processing and recovery decisions

Synza owns a Jazz-backed durable webhook queue and its asynchronous processor. [[deployment|Deployment]] owns execution targets and platform activation.

The Stripe integration owns the inbox, scheduling, snapshot codecs, and processor. Synza core receives provider-independent verified evidence; it does not depend on Stripe event types or queue states.

Keep durable inbound receipt separate from [[appEvents|best-effort host callbacks]]. That interface owns outgoing notification behavior; the internal inbox does not guarantee callback delivery.

This follows [Stripe's guidance](https://docs.stripe.com/webhooks#handle-events-asynchronously): acknowledge promptly and process through a queue. Keeping that queue internal preserves a simple host integration without queue infrastructure or consumer APIs.

Lago illustrates [durable receipt](https://github.com/getlago/lago-api/blob/2355a978a8c508d8bda51a38e4d384671c1465a3/app/services/inbound_webhooks/create_service.rb#L18-L33) and [recovery scans](https://github.com/getlago/lago-api/blob/2355a978a8c508d8bda51a38e4d384671c1465a3/app/jobs/clock/inbound_webhooks_retry_job.rb#L7-L10). Its receipt completion follows job dispatch, not billing completion.

- **Ingress:** apply [[setup#Integration configuration and lifecycle#Synza lifecycle|lifecycle admission]] before accepting webhook work; processor-loop unavailability returns HTTP 503. For admitted requests, verify the raw-body signature and configured destination, then confirm durable acceptance of deduplicated, recoverable pending work before returning HTTP 200. Return HTTP 400 for malformed input or invalid signatures, and `5xx` for failed or uncertain durable receipt. Process accepted work asynchronously; acknowledgment confirms durable receipt, not completed billing effects.
- **Duplicates:** while lifecycle admission permits webhook requests, return HTTP 200 for an already accepted event only when its recoverable work is durable or its processing is complete. For unfinished receipts, compare required work without replacing it. Completed receipts use scoped event identity and completion, not historical input comparison. Signed ingress validation still applies.
- **Acceptance:** workers verify current claim ownership and accept local effects, processing status `processed`, and cleared work columns atomically under [[storage#Jazz transaction acceptance|Jazz acceptance]]. Store no completion timestamp. Completed reentry returns before decoding unfinished work. Confirmed failure does not establish completion. Stripe calls and host notifications stay outside this boundary.
- **Recovery:** when invoked, Synza retries or reconciles incomplete operation and webhook work within the selected bounds. Unresolved outcomes may remain blocked; eventual completion is not promised. A new host-facing billing recovery method is not required.
- **Retention:** webhook records have no automatic expiry, including after Customer removal. Preserve scoped event identity, completion, and required terminal resource keys. Keep required recovery facts while work is unfinished; clear work-only facts at accepted completion. Claim expiry and retry budgets are not retention limits. Removing a record removes its event-level duplicate protection and any terminal protection it owns.

[[stripeSchema#Stripe tables#Webhook event|Webhook schema]] defines diagnostic derivation. Clearing fields does not guarantee erasure from Jazz history or backups.

Each processing claim uses a fresh ownership token and claim time. Expiry derives from that time plus one uniform internal lease duration; changing the duration changes expiry for outstanding claims. Expiry permits replacement; it does not prove the previous worker stopped. Every completion or failure write checks current ownership. Claim replacement preserves the original receipt identity and `receivedAt`; it cannot authorize duplicate remote effects.

Each accepted claim or reclaim moves eligible work to `processing` and increments `attemptCount` once. A successful attempt accepts local effects and `processed` together. Normal processing failure becomes `blocked`; no transient-read failure branch returns it to pending. Leaving `processing` clears ownership. [[stripeSchema#Stripe tables#Webhook event|Webhook schema]] owns state fields.

Processing retries, Stripe SDK retries, and Stripe redelivery are separate. Retry confirmed transient failures only where doing so preserves the original operation. Stripe mutations retain the original request identity and parameters under [[stripe#Remote execution and local acceptance|the retry-window rules]]. Lease expiry, interruption, and retry exhaustion prove neither remote failure nor permission to replace an operation. Reconcile uncertain remote outcomes and uncertain local acceptance rather than blindly repeating effects.

Claim duration, processing-attempt budgets, concurrency, and cleanup bounds stay internal. Select finite bounds and verify their interaction against supported operation paths, indexed due-work discovery, and crash tests. Processing-attempt exhaustion stops automatic attempts and preserves blocked work and recovery evidence; it does not authorize deletion.

The database-only attempt helpers use a uniform 60-second lease and five accepted attempts. Pending work is immediately eligible. Eligible exhausted work becomes `blocked` without another claim or count increment. Unexpired ownership remains valid.

Missing evidence, unknown processing outcomes, and normal failures block. Uncertain attempt persistence propagates without automatic retry or compensation. Read-only discovery recovery below is separate from processing attempts.

The processor discovers immediate pending work by status and first receipt time, and expired claims in a separate bounded, indexed batch. It processes claims sequentially. Uncertain completion preserves the claim for original-event reconciliation. Claim, input, or failure-persistence errors outside item handling stop the loop.

Synza can reattempt the read-only discovery scan when native Jazz reports an `all` failure. Discard partial scan results and rebuild both queries. Before the first successful scan, stop after five failed scans, with waits of one, two, four, and eight seconds.

After startup discovery succeeds, continue these safe-read probes until recovery or shutdown. Cap waiting at eight seconds and emit one sanitized diagnostic at the fifth consecutive failure. A complete successful scan resets backoff and diagnostic escalation and restores admission; an empty scan counts as success. Probes do not consume processing attempts.

Native read errors do not distinguish transient outages from every permanent query or decoding failure. Safe-read reattempts do not establish transience. Explicit validation failures, defects, interruption, and arbitrary public error codes do not authorize another attempt. Startup exhaustion rejects creation. Unsafe failures stop processing, preserve retained work, and keep admission closed. Stop wakes recovery waiting and prevents another scan or admission reopening.

Worker termination diagnostics contain only reason kinds and allowlisted error codes. Clean shutdown stays silent; diagnostics do not change admission, cleanup, or billing outcomes.

[[stripeSchema#Stripe tables#Webhook event|Stripe schema]] defines processing fields. Delivery verification and ordering follow [[stripeNotifications#Notifications and reconciliation|Stripe notification rules]]; correlation follows [[stripe#Operation identity and correlation|its operation contract]].

Startup discovery finds unfinished webhook work even if a crash prevented its wake-up. Reuse webhook-event records; no host queue is required. [[setup#Integration configuration and lifecycle|Setup]] owns the public surface and lifecycle.

Verify restart recovery by stopping after confirmed durable webhook receipt but before dispatch, reopening the same persistent SQLite store, and demonstrating startup discovery of recoverable pending work. Memory or an isolated scheduling check cannot establish this result.

Persistent Jazz storage does not supply execution after an HTTP response. [[vercelAdapter|Proposed Vercel support]] separates Function ingress from Daemon processing. It is not verified support or a selected generic queue framework.

Persist native event identity, destination, and unfinished work columns before acknowledging selected work. Keep terminal invoice and method keys native. Upgrade, schedule, and renewal work retain original correlation, not historical terms. Renewal uses [[stripe#Payment coverage evidence|the original invoice]]. Ingress performs no provider work. Event-ID retrieval alone is insufficient.

Signed ingress verifies the pinned API version. Valid default-only events are acknowledged without storage or queue work. Other unsupported types return HTTP 422 without receipt. [[stripeNotifications#Notifications and reconciliation|Notification rules]] define selected events.

[[stripeSchema#Stripe tables#Webhook event|Webhook schema]] defines native recovery facts, scheduling, and claims. Demonstrate recovery coverage for each supported event. [[stripeExecution#Operator reconciliation|Operator reconciliation]] defines exceptional evidence-led resolution and current tooling limits.

Persist unresolved or blocked work with the required [[stripeSchema#Stripe tables#Webhook event|webhook state]]. Logs supplement the durable record; they are not its replacement. Exclude credentials, raw signed bodies, and unfiltered provider errors. Operator intervention remains available when automatic reconciliation cannot establish an outcome; this requires visibility, not public queue, retry, or recovery controls. Development replay follows [[stripeNotifications#Development delivery retry|the CLI contract]].

Catalog publication follows [[stripeExecution#Completion and recovery#Catalog recovery limits|its recovery limits]].

## Implementation work

Demonstrate the agreed guarantees without treating every representation choice as a product decision.

- Enforce shared Product coordination across overlapping publishers.
- Accept current-version selection while preserving Group/default constraints.
- Correlate repeated processing, retained request facts, and completions.
- Align production selection with captured timing, price-based immediate upgrades, boundary changes, one-call future-intent conversions, and cross-currency replacement.
- Preserve partial cleanup progress. Verify prerequisites before dependent mutations and resume from sufficient returned state without mandatory extra reads.
- Establish authorized operator resolution through available verification and acceptance paths. Report missing tooling without claiming recovery support.
- Coordinate disabled-Customer cleanup, late purchase completions, and the verified gate before final local deletion.
- Verify the implemented [[stripe#Remote execution and local acceptance|SDK retry bound]], [[stripeSchema#Stripe tables#Retained request context|request encoding]], and operation-specific recovery. Remaining reconciliation bounds and error encodings depend on the selected operation.

Use the [[stripeNotifications#Notifications and reconciliation#Acceptance examples|delivery examples]] and [[stripe#Remote execution and local acceptance#Acceptance examples|remote recovery examples]] to check the chosen mechanisms. Escalate a design choice if it changes the guarantees above.
