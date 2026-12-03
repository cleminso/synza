# Report usage

Record one identified consumption attempt against a Customer's eligible Feature allocations, or return its previously accepted decision.

## Table of contents

Follow the first attempt through acceptance, then handle replay and uncertain outcomes.

- [Goal and prerequisites](#goal-and-prerequisites)
- [Example: Generate an image](#example-generate-an-image)
- [Report flow](#report-flow)
- [Retry and failure](#retry-and-failure)
- [Reporting scenarios](#reporting-scenarios)

## Goal and prerequisites

A trusted host reports consumed units for an existing Customer using a caller-generated identity for this report.

In the image-generation workflow below, the host checks before generation and reports consumption only after generation succeeds.

The host resolves and authorizes the Customer under [[billingApi#Customer resolution|Billing API]]. [[allowances#Quantity accounting|Quantity rules]] and [[allowances#Report identity and replay|identity rules]] govern input and intent. Reporting changes local allowance accounting, not provider usage billing or invoicing.

A check can inform the host's action but reserves no units. The host's work is outside atomic reporting acceptance; it must handle a report refusal even after an earlier check succeeded.

## Example: Generate an image

Assume Customer `user_123` exists and metered Feature `image_credits` is configured. The Customer has 100 units available; one successful image consumes one unit.

For this example, the host identifies the generation request as `image-job-42` and derives report identity `image-job-42:credits` from it. These are illustrative values, not registration calls or a prescribed ID format.

1. The Customer requests an image. The host authorizes the Customer and checks whether one unit is available.
2. If the check allows the action, the host generates the image. If generation fails, it does not report consumption.
3. After successful generation, the host reports `amount: 1` for Customer `user_123` and Feature `image_credits`, using `attemptId: "image-job-42:credits"`.
4. If Synza accepts consumption and no other accounting changes occur, the available allowance falls from 100 to 99 units.

Another request can consume allowance between the check and the report. If reporting refuses consumption, the image already exists and the host must handle that refusal; the check did not reserve its unit.

If the report's outcome is uncertain, the host retains or reconstructs `image-job-42:credits` and retries with the same Customer, Feature, and amount. It does not generate another image or a new report identity. Another image report needs its own identity; another Feature report for the same operation also needs a distinct identity under [[allowances#Report identity and replay|identity rules]].

See [[reportUsage#Retry and failure|Retry and failure]] for recovery and [[billingApi#Allowance checks and reporting|Billing API]] for the explicit calls and result contracts.

## Report flow

Return a historical decision or accept one new decision without duplicate or partial consumption.

1. Authorize and validate under [[authorization#Host boundary|host authorization]] and [[allowances#Quantity accounting|quantity rules]].
2. Resolve the report under [[allowances#Report identity and replay|identity and replay rules]]. Return an existing accepted decision or evaluate a new attempt; changed intent conflicts.
3. For a new attempt, validate the target under [[allowances#Report eligibility|report eligibility]], then evaluate eligible allowance at the [[allowances#Report decision time|accepted decision instant]], applying due renewal, replacement, and consumption-order rules. Invalid targets return an error without binding the identity.
4. Accept the decision, replay protection, and accounting changes atomically. Consume the full amount or refuse without consumption deductions. Due renewal still applies on refusal.
5. Return the original or newly accepted `ReportResult` under [[billingApi#Allowance results|Billing API]]. It contains `success` and `consumed`, not a balance snapshot.

Identity lookup and new-decision acceptance must remain correct under competing requests and lifecycle changes. The sequence above describes required outcomes, not separate transactions or a prescribed locking mechanism. Preserve accepted consumption effects under [[allowances#Renewal boundaries|replacement reconciliation]].

Completion means the attempt has one accepted success or refusal, with lasting replay evidence. A replayed success does not authorize new application work.

## Retry and failure

Retry must discover an existing decision or safely establish one, not consume the same attempt again.

Follow [[allowances#Report identity and replay|the identity contract]] for concurrency, changed intent, historical results, and retention. [[allowances#Report decision time|Decision time]] distinguishes accepted replay, confirmed-conflict reevaluation, and uncertain acceptance. [[storage#Report acceptance|Report acceptance]] owns atomic recovery.

A business refusal completes the attempt; validation or authorization failure does not. After uncertain acceptance, continue with the original report identity rather than repeating the host's application work. The cases below illustrate these contracts.

## Reporting scenarios

These cases illustrate the existing rules, not additional policies. Each case starts independently. Requests are valid and currently authorized unless stated otherwise.

### Normalize amount and reject changed intent

Omitted amount and explicit `1` identify the same intent under [[allowances#Report identity and replay|replay rules]].

**Request:** Report Messages for Customer A with identity `request-42`, omitting amount.

**Example flow:**
- Messages has 10 eligible units. Synza accepts consumption of one unit.
- Retry `request-42` with explicit amount `1`.
- Reuse `request-42` with amount `2`, then with Feature Images and amount `1`.

**Result:** The identical retry returns the original success; Messages remains at 9. Both changed-intent requests conflict and consume nothing. A separate Images report needs another identity. Customer B can independently use `request-42`.

### Replay refusal after renewal

Renewal changes available allowance, not an accepted refusal.

**Request:** Consume 5 units using identity `attempt-A` when only 3 are eligible.

**Example flow:**
- Synza accepts refusal with zero consumption.
- Renewal discards the 3 unused units and grants 10.
- Retry `attempt-A` with the same Feature and amount.
- Submit a genuinely new 5-unit attempt as `attempt-B`.

**Result:** A replays its original refusal; the balance remains 10. B succeeds and leaves 5. Renewal is not undone or blocked by replay.

### Reject invalid targets without binding identity

[[allowances#Report eligibility|Report eligibility]] rejects unknown and Boolean targets before accepting a consumption decision.

**Request:** Report one unit for Customer A with an unused identity `attempt-invalid`, targeting a Boolean Feature.

**Example flow:**
- Synza rejects the target as invalid input. An unknown Feature target has the same classification.
- The host corrects the target to metered Messages, using the same identity and amount. Messages has 10 eligible units.
- Synza accepts consumption of one unit.

**Result:** The validation error did not bind the identity. The corrected attempt succeeds and leaves 9 units. Further identical retries replay that success; changed intent now conflicts.

### Competing reports with insufficient allowance

Concurrent reports follow [[storage#Report acceptance|one valid acceptance order]], without overspending.

**Request:** Two distinct attempts each request 7 units from the same eligible balance of 10.

**Example flow:**
- Both requests arrive concurrently; no renewal or other balance change occurs.
- Synza accepts one report first, consuming 7.
- The other report is evaluated with 3 remaining and is refused.
- Retry both reports with their original identities and inputs.

**Result:** Either attempt can win. Exactly one consumes 7; the other consumes zero. Both retries replay their respective decisions. The balance remains 3, not negative.

### Report before or after replacement

Accepted business order determines which allocation serves a new report under [[allowances#Replacement policies|Fresh replacement]].

**Request:** Report 7 units while an eligible replacement changes the allowance from 10 to 5.

**Example flow:**
- Start mid-period with no prior consumption and no other eligible allocations. Both versions use the same Feature and reset interval.
- Report first: accept the 7-unit source deduction, then grant the target limit of 5 once.
- Alternatively, from the same starting state, accept replacement first, then evaluate the 7-unit report.

**Result:** Report first succeeds and the target has 5 Fresh units. Replacement first leaves 5 available and the report is refused. Retrying the successful report does not consume target units. Do not mix the old balance check with the new accounting state or rewrite an accepted deduction.

### Replay after cancellation

Subscription status does not end replay protection while the Customer identity is retained.

**Request:** Retry an earlier successful 4-unit report after subscription cancellation.

**Example flow:**
- Synza accepts the original report and consumes 4 units.
- The subscription is canceled; the same Customer identity remains.
- A currently authorized caller retries the same Feature, amount, and identity.
- The Customer later subscribes again and the authorized caller retries once more.

**Result:** Both retries return the original success without another deduction or reevaluating current allowance eligibility. Neither replay grants current access or permission to repeat application work. Customer removal and ID reuse remain separate lifecycle decisions.
