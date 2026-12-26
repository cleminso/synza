# Review a Synza change

Select questions for the affected guarantee. Compare the [complete workflow](../lat.md/cookbook.md#review-the-complete-workflow) with its approved design. Tests constrain behavior, not architecture.

## Contents

- [Caller and ownership](#caller-and-ownership)
- [Acceptance and recovery](#acceptance-and-recovery)
- [Evidence and cost](#evidence-and-cost)

## Caller and ownership

- Which existing operations could this change reuse or compose? Which guarantee requires a separate implementation?
- Trace each affected entry through refusal, success and uncertainty. What must the caller know, construct, coordinate and interpret? Does a helper remove work or just forward arguments?
- Do trusted, HTTP and delivery paths share the right [decisions](../lat.md/architecture/boundaries.md#application-composition)? Does [authorization](../lat.md/architecture/authorization.md) cover the actual transition before writes? Are reused destinations still permitted?
- Can inputs contradict one another? Can a retry or late event target a replacement Customer? Are requested, observed and accepted states distinct?
- Do Promise and Effect results agree? Does [Quick Info](../AGENTS.md#testing) match reachable results, failures and dependencies, including omitted, explicit `undefined` and conditional inputs where allowed? Does the browser load only public data and checks?

## Acceptance and recovery

- What must [commit together](../lat.md/architecture/storage.md#acceptance-composition)? What can change before confirmation? Can a callback, closure or deferred Effect reuse an expired transaction or repeat remote work? Does interruption preserve cleanup and failure meaning?
- Which [provider facts](../lat.md/interfaces/stripe.md#verification-by-operation) prove account, mode, ownership, operation identity and applied terms? Can malformed data look like a rejected write? What reaches serialized errors or diagnostics?
- After a lost response or verdict, what prevents duplicate obligations or grants under concurrent retry and [delivery](../lat.md/architecture/webhookProcessing.md#receipt-and-effect-acceptance)? Can replay execute the original command?
- Compare [notifications](../lat.md/interfaces/webhook.md#handler-execution) across entry points. Contrast independent activation with cleanup followed by dependent work. Check duplicates, deleted Customers, absent handlers and failed callbacks.

## Evidence and cost

- Compare keeping the current design with the [simpler alternative](../lat.md/cookbook.md#choose-the-work). What breaks without each extra guard, read, stored fact or callback? Is the failure reachable under supported conditions? Consider costs to the host, Customer and operator.
- Which check catches the counterexample? Check related paths for the same defect. Distinguish reproduction, documented risk, constructed cases and unsupported configurations. What remains unverified with doubles?
- Cite the affected caller and contract for each finding. Explain the failure or maintenance cost, the smallest correction and remaining uncertainty. Use the [project workflow](../AGENTS.md#scope) for approval and measurements.
