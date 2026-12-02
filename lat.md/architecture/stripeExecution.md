# Stripe execution

This contract assigns coordination and recovery responsibilities across Stripe and Jazz. It selects internal queued webhook processing, not a complete implementation.

## Table of contents

Read the execution boundaries before choosing mechanisms.

- [Publication coordination](#publication-coordination)
- [Completion and recovery](#completion-and-recovery)
  - [Catalog recovery limits](#catalog-recovery-limits)
- [Subscription change coordination](#subscription-change-coordination)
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

- Each existing owner has at most one pending provider action. Keep its identity, sender state, and necessary frozen inputs in native fields. Retain retry origin for actions that recover request execution; verification-only cleanup uses the narrower checkpoint below.
- Derive the method, route, constants, and correlation metadata from the action and frozen bindings. Same-key retries must reconstruct the original parameters; current profile, return URLs, and provider phase observations are not substitutes.
- Match completion by original request identity. An old completion must not replace, clear, or restore its successor's pending work.
- Accept retained-request changes atomically with related local state under [[storage#Jazz transaction acceptance|Jazz acceptance]].
- Retain sufficient original input while an action is unfinished or an SDK sender remains active, including after business acceptance. Accept required native result and clearance facts before retiring a stopped, verified prerequisite.
- Promote verified fixed subscription correlation to [[stripeSchema#Stripe tables#Subscription linkage|native operation groups]] atomically with the related checkpoint. Accepted readers use those groups, not permanent compact transport JSON.
- Clear pending action state only after required native facts are durable and its sender has stopped. Retire a prerequisite before admitting its next dependent mutation. Absence alone is not sender-stop proof; the admission and retirement invariants must establish it.
- Provider request-step retention is separate from [[purchases#Retention and closure|purchase-key replay retention]]. Compaction must preserve stable purchase identity, exact target and source correlation, and terminal replay evidence.
- A timeout or expired retry window does not resolve an outcome or permit removal of needed evidence. No fixed entry cap or expiry is selected.
- Missing local mapping or lost request context does not establish noncreation. Publication may remain blocked pending manual reconciliation.

[[stripeSchema#Stripe tables#Retained request context|Stripe schema]] owns request encoding. [[storage#Jazz transaction acceptance|Jazz acceptance]] owns local conflict handling. [[stripe#Remote execution and local acceptance|Stripe]] owns provider retry semantics and uncertainty examples. [[allowances#Report identity and replay|Usage replay]] remains separate from delivery deduplication.

Current-state-only verification requires proof that the original sender cannot still change the observed state. Check this proof before provider reads and recheck it at local acceptance. A causally verified original execution can waive a redundant SDK-stop gate; a `verifiedResult` label alone cannot.

Causal verification can permit business acceptance before the SDK sender stops. It does not permit deleting that sender's retained request. Absence can imply completed transport only where enforced write and deletion invariants establish that fact.

Restart does not distinguish a dead sender from a suspended sender. Synza adds no automatic takeover or elapsed-time proof. Missing sender-stop evidence keeps unsafe continuation blocked; this is a recovery limit, not proof of provider failure.

Customer Checkout expiry and schedule cancellation use the [[stripeSchema#Stripe tables#Customer association|cleanup checkpoint]]. Only the invocation that admits the action sends it. That invocation keeps the original retry key and cutoff. Later calls verify terminal state without resending. Match sender-completion writes and checkpoint retirement to the original attempt identity. Retain targets found only through discovery until verified retirement. Customer DELETE keeps its separate admission and deletion-verification barrier.

**Open review:** retain current cross-call resend limits and stranded-sender recovery boundaries? Sender-stop requirements and no automatic takeover remain unchanged. [Retained-request recovery work](../../todo.md/stripeExecution.md#remote-mutation-recovery) owns the review.

Accepted upgrade and cross-currency readers use native correlation rather than frozen wire bodies. Keep a schedule's temporary source-phase snapshot only while its update remains retryable. Enforce action retirement at its owning acceptance boundary, not through a generic pruner, history table, expiry policy, or new public API.

Bind all subscription request steps to one immutable account and mode pair. Preserve the verified original upgrade invoice, original schedule, and source-cancellation checkpoint separately from mutable observations. A later `latest_invoice` or observed schedule association cannot replace these bindings.

### Catalog recovery limits

Catalog publication context is recorded best-effort. Product and Price calls require no mandatory pre-call Jazz acceptance of that context.

See [[stripe#Remote execution and local acceptance#Agreed rule|Catalog retry rules]] for cutoff and duplicate-creation limits.

This exception does not change shared Product coordination, accepted verified mappings before purchase readiness, payment verification, or captured Checkout terms.

A crash can lose context that was not retained. Automatic recovery across restart is not guaranteed. Manual reconciliation may be inconclusive and leave publication blocked. Missing evidence establishes neither noncreation nor confirmed failure.

Stop the former publisher before reconciling its claim. Verify the original request identity, destination, and expected terms on the observed Stripe resource before accepting its mapping checkpoint and releasing the claim. Reconciliation does not send a replacement request or mark the version ready. If evidence is missing, the claim stays blocked.

For an unknown Product or Price creation outcome, establish the original result before starting a new create operation.

This recovery example starts with a paid Plan version that is not purchase-ready:

1. Accept the Product result and retain its `verifiedResult` request entry.
2. Fail to capture the dependent Price request. Send that request and lose its response.
3. Stop the publisher, then reconcile the older verified Product request.

Reconciliation fails with `BLOCKED`. Keep the claim and leave the version unready. A later attempt to publish this logical Plan remains blocked and sends no Product or Price write.

Retain available facts until no longer needed to classify or recover the outcome. [[stripeSchema#Stripe tables#Publication recovery data|Stripe schema]] inventories their representation; it does not impose another persistence gate.

[[stripe#Remote execution and local acceptance|Stripe retry rules]] require the original context for unresolved retries. [[stripeExecution#Processing and recovery decisions|Processing and recovery decisions]] owns the recovery entry point.

## Subscription change coordination

[[stripe#Subscription operations#Future intent and upgrade conflicts|Stripe change mappings]] own provider sequencing. Synza coordinates each dependent step under the original operation, not as separate host resume and upgrade calls.

[[storage#Purchase admission|Purchase admission]] confirms local identity and occupancy before provider creation. Different keys cannot bypass logical-Plan occupancy or unresolved Group conflicts.

Admission fixes the source assignment and exact target. First verified preparation fixes the source period and execution facts required by the action.

Accept preparation before any provider mutation, including cleanup, card configuration, cancellation, schedule work, or Checkout creation. First preparation after renewal may use the new period. Reentry and removal recovery cannot change the saved binding.

Missing or conflicting preparation blocks dependent mutations. Do not reconstruct the admission-period history from invoices or completed receipts. Delayed coverage verification uses the [[stripe#Payment coverage evidence|original paid invoice and complete provider lines]], not signed periods.

For ordinary same-currency, same-interval upgrades, retain confirmed schedule-release and cancellation-clearing progress separately from payment. Accept local future-intent changes only after provider cleanup is confirmed. Interrupted work must not restore cleared intent or blindly repeat cleanup.

No transaction spans provider cleanup, payment, and local acceptance. A failed prerequisite blocks the dependent upgrade; an unknown prerequisite requires reconciliation. Match delayed completions to their original step, including when cleanup succeeded but payment or local acceptance did not.

[[stripe#Subscription operations#Same-Plan resume|Resume verification]] can use sufficient returned Stripe state. Additional provider reads serve missing, conflicting, or unknown evidence, not a mandatory post-mutation fetch. Preserve pending-operation identity when continuing or reconciling an upgrade; a different Plan request cannot replace unresolved work.

[[subscriptions#Cross-currency replacement|Cross-currency replacement]] rejects conflicting future work instead of clearing it. Retain the new target subscription, verified terms and settlement, and confirmed source period-end cancellation separately. Payment alone does not permit local replacement; unknown cancellation remains pending under the original operation.

## Customer removal coordination

[[customers#Removal|Customer removal]] owns disablement and final local deletion. Synza coordinates provider cleanup while the Customer remains disabled.

Confirm local disablement before provider cleanup. Reject new billing effects while retaining historical and replay state needed during removal. Correlate late Checkout or purchase completions with cleanup work, never with local reactivation.

[[stripe#Customer lifecycle#Customer removal|Stripe removal]] owns provider actions. Retain original operation identities, correlation evidence, and confirmed step results until every required cleanup result is verified. Failed or unknown cleanup leaves the Customer disabled; retries continue the same removal operation and preserve confirmed progress.

Only after verified cleanup can final local removal delete the full Customer billing and replay state, without an application-level removed-ID reservation. [[storage#Customer removal acceptance|Storage]] owns local deletion acceptance and technical storage limits; Jazz soft-deletion history does not reserve that public ID or promise physical erasure.

Block cleanup while a resource creator remains unknown or a sender can still create or change required cleanup resources. An elapsed retry window is not sender-stop proof. Use the causal-execution and current-state rules under [[stripeExecution#Completion and recovery|Completion and recovery]], not a result label alone.

Before admitting Customer DELETE, complete the current attempt's discovery and all pages. Close open Checkout Sessions and active or not-started schedules one target at a time. Retire stopped terminal targets; keep verified closures in that attempt only. An interruption before DELETE admission requires rediscovery.

Admit the original Customer DELETE request only after its prerequisites are verified. That durable request is the restart barrier. Later attempts verify or resend the same idempotent DELETE without rediscovery or reconstruction of commercial history. A sufficient scoped deletion result needs no universal post-DELETE Subscription GET.

Removal verifies resource identity, ownership, closure, and sender safety, not purchase commercial terms. Purchase acceptance still requires full terms and payment verification. Final local deletion requires verified scoped Customer deletion and unchanged native Customer identity and `removalId`.

Customer removal does not delete shared webhook records. Their [[stripeExecution#Processing and recovery decisions|retention contract]] preserves duplicate-processing evidence independently of Customer-owned replay history.

## Processing and recovery decisions

Synza owns a Jazz-backed durable webhook queue and its asynchronous processor. [[deployment|Deployment]] owns execution targets and platform activation.

The Stripe integration owns the inbox, scheduling, snapshot codecs, and processor. Synza core receives provider-independent verified evidence; it does not depend on Stripe event types or queue states.

Keep durable inbound receipt separate from [[appEvents|best-effort host callbacks]]. That interface owns outgoing notification behavior; the internal inbox does not guarantee callback delivery.

This follows [Stripe's guidance](https://docs.stripe.com/webhooks#handle-events-asynchronously): acknowledge promptly and process through a queue. Keeping that queue internal preserves a simple host integration without queue infrastructure or consumer APIs.

Lago illustrates [durable receipt](https://github.com/getlago/lago-api/blob/2355a978a8c508d8bda51a38e4d384671c1465a3/app/services/inbound_webhooks/create_service.rb#L18-L33) and [recovery scans](https://github.com/getlago/lago-api/blob/2355a978a8c508d8bda51a38e4d384671c1465a3/app/jobs/clock/inbound_webhooks_retry_job.rb#L7-L10). Its receipt completion follows job dispatch, not billing completion.

- **Ingress:** apply [[setup#Integration configuration and lifecycle#Synza lifecycle|lifecycle admission]] before accepting webhook work; processor-loop unavailability returns HTTP 503. For admitted requests, verify the raw-body signature and configured destination, then confirm durable acceptance of deduplicated, recoverable pending work before returning HTTP 200. Return HTTP 400 for malformed input or invalid signatures, and `5xx` for failed or uncertain durable receipt. Process accepted work asynchronously; acknowledgment confirms durable receipt, not completed billing effects.
- **Duplicates:** while lifecycle admission permits webhook requests, return HTTP 200 for an already accepted event only when its recoverable work is durable or its processing is complete. For unfinished receipts, compare required work without replacing it. Completed receipts use scoped event identity and completion, not historical input comparison. Signed ingress validation still applies.
- **Acceptance:** workers verify current claim ownership and accept local effects, processing status `processed`, `processedAt`, and removal of work-only facts atomically under [[storage#Jazz transaction acceptance|Jazz acceptance]]. Reentry for completed receipts returns before decoding unfinished work. Confirmed failed attempts update processing state without successful completion. Stripe calls and host notifications are outside that atomic boundary.
- **Recovery:** when invoked, Synza retries or reconciles incomplete operation and webhook work within the selected bounds. Unresolved outcomes may remain blocked; eventual completion is not promised. A new host-facing billing recovery method is not required.
- **Retention:** webhook records have no automatic expiry, including after Customer removal. Preserve scoped event identity, completion, and required terminal resource keys. Keep required recovery facts while work is unfinished; clear work-only facts at accepted completion. Claim expiry and retry budgets are not retention limits. Removing a record removes its event-level duplicate protection and any terminal protection it owns.

[[stripeSchema#Stripe tables#Webhook event|Webhook schema]] defines diagnostic derivation. Clearing fields does not guarantee erasure from Jazz history or backups.

Each processing claim uses a fresh ownership token and claim time. Expiry derives from that time plus one uniform internal lease duration; changing the duration changes expiry for outstanding claims. Expiry permits replacement; it does not prove the previous worker stopped. Every completion or failure write checks current ownership. Claim replacement preserves the original receipt identity and `receivedAt`; it cannot authorize duplicate remote effects.

Each accepted claim or reclaim moves eligible work to `processing` and increments `attemptCount` once. A successful attempt accepts local effects and `processed` together. A confirmed failed attempt returns to `pending` only when retry is safe and within budget; otherwise it becomes `blocked`. Leaving `processing` clears ownership. [[stripeSchema#Stripe tables#Webhook event|Webhook schema]] owns required and absent fields for each state.

Processing retries, Stripe SDK retries, and Stripe redelivery are separate. Retry confirmed transient failures only where doing so preserves the original operation. Stripe mutations retain the original request identity and parameters under [[stripe#Remote execution and local acceptance|the retry-window rules]]. Lease expiry, interruption, and retry exhaustion prove neither remote failure nor permission to replace an operation. Reconcile uncertain remote outcomes and uncertain local acceptance rather than blindly repeating effects.

Claim duration, processing-attempt budgets, concurrency, and cleanup bounds stay internal. Select finite bounds and verify their interaction against supported operation paths, indexed due-work discovery, and crash tests. Processing-attempt exhaustion stops automatic attempts and preserves blocked work and recovery evidence; it does not authorize deletion.

The current database-only attempt helpers use a uniform 60-second lease, five accepted attempts, and a five-second retry delay. Eligible exhausted work becomes `blocked` without another claim or count increment. Unexpired ownership remains valid.

Only a trusted `transient_read_failure` classification permits another pending attempt within budget. Missing evidence, unknown processing outcomes, and other failures block. Current consumer errors do not prove this retry classification. Uncertain attempt persistence propagates without automatic retry or compensation.

The processor discovers due work and expired claims in separate bounded, indexed batches, then processes claims sequentially. Uncertain completion preserves the claim for original-event reconciliation. Claim, processing-input, or failure-persistence errors outside item handling stop the loop; recovery never blindly repeats these operations.

Synza can reattempt the read-only discovery scan when native Jazz reports an `all` failure. Discard partial scan results and rebuild both queries. Before the first successful scan, stop after five failed scans, with waits of one, two, four, and eight seconds.

After startup discovery succeeds, continue these safe-read probes until recovery or shutdown. Cap waiting at eight seconds and emit one sanitized diagnostic at the fifth consecutive failure. A complete successful scan resets backoff and diagnostic escalation and restores admission; an empty scan counts as success. Probes do not consume processing attempts.

Native read errors do not distinguish transient outages from every permanent query or decoding failure. Safe-read reattempts do not establish transience. Explicit validation failures, defects, interruption, and arbitrary public error codes do not authorize another attempt. Startup exhaustion rejects creation. Unsafe failures stop processing, preserve retained work, and keep admission closed. Stop wakes recovery waiting and prevents another scan or admission reopening.

Worker termination diagnostics contain only reason kinds and allowlisted error codes. Clean shutdown stays silent; diagnostics do not change admission, cleanup, or billing outcomes.

[[stripeSchema#Stripe tables#Webhook event|Stripe schema]] defines processing fields. Delivery verification and ordering follow [[stripeNotifications#Notifications and reconciliation|Stripe notification rules]]; correlation follows [[stripe#Operation identity and correlation|its operation contract]].

Startup discovery finds unfinished webhook work even if a crash prevented its wake-up. Reuse webhook-event records; no host queue is required. [[setup#Integration configuration and lifecycle|Setup]] owns the public surface and lifecycle.

Verify restart recovery by stopping after confirmed durable webhook receipt but before dispatch, reopening the same persistent SQLite store, and demonstrating startup discovery of recoverable pending work. Memory or an isolated scheduling check cannot establish this result.

Persistent Jazz storage does not supply execution after an HTTP response. [[vercelAdapter|Proposed Vercel support]] separates Function ingress from Daemon processing. It is not verified support or a selected generic queue framework.

Persist native event identity, destination, processing kind, and required recovery facts before acknowledging receipt. Upgrade, schedule, and renewal work retain original-operation and resource correlation, not historical term collections. Renewal reads the exact original invoice and complete provider lines under [[stripe#Payment coverage evidence|coverage verification]]. Do not perform provider reads or mutations merely to prepare ingress. Event-ID retrieval alone is not durable recovery input.

Signed ingress verifies the pinned API version. Unsupported event types return HTTP 422 without receipt. [[stripeNotifications#Notifications and reconciliation|Notification rules]] define selected events.

[[stripeSchema#Stripe tables#Webhook event|Webhook schema]] defines native recovery facts, scheduling, and claims. Demonstrate recovery coverage for each supported event. [Stripe execution work](../../todo.md/stripeExecution.md) tracks incomplete support and verification.

Persist unresolved or blocked work with the required [[stripeSchema#Stripe tables#Webhook event|webhook state]]. Logs supplement the durable record; they are not its replacement. Exclude credentials, raw signed bodies, and unfiltered provider errors. Operator intervention remains available when automatic reconciliation cannot establish an outcome; this requires visibility, not public queue, retry, or recovery controls. Development replay follows [[stripeNotifications#Development delivery retry|the CLI contract]].

Catalog publication follows [[stripeExecution#Completion and recovery#Catalog recovery limits|its recovery limits]].

## Implementation work

Demonstrate the agreed guarantees without treating every representation choice as a product decision.

- Enforce shared Product coordination across overlapping publishers.
- Accept current-version selection while preserving Group/default constraints.
- Correlate repeated processing, retained request facts, and completions.
- Preserve partial subscription-cleanup progress and verify prerequisite results before upgrades. Reconcile resume from sufficient returned state without mandatory extra reads.
- Coordinate disabled-Customer cleanup, late purchase completions, and the verified gate before final local deletion.
- Verify the implemented [[stripe#Remote execution and local acceptance|SDK retry bound]], [[stripeSchema#Stripe tables#Retained request context|request encoding]], and operation-specific recovery. Remaining reconciliation bounds and error encodings depend on the selected operation.

Use the [[stripeNotifications#Notifications and reconciliation#Acceptance examples|delivery examples]] and [[stripe#Remote execution and local acceptance#Acceptance examples|remote recovery examples]] to check the chosen mechanisms. Escalate a design choice if it changes the guarantees above.
