# Stripe simplification audit

Use this guide for one decision at a time. Run a provider experiment only if the result could change a commercial decision or simplify Synza. The [implementation checklist](index.md#stripe) owns progress.

## Contents

- [Select a question](#select-a-question)
- [Test necessity](#test-necessity)
- [Run an approved experiment](#run-an-approved-experiment)
- [Increment 5 evidence](#increment-5-evidence)
- [Report the decision](#report-the-decision)

## Select a question

For the [Subscription refactor](subscriptionRefactor.md), check the [Schedule rules](../lat.md/interfaces/stripe.md#subscription-operations) and other provider assumptions that affect the selected workflow. Increment numbers identify historical evidence, not implementation order. Review the remaining domains in priority order after Subscription implementation.

| Priority | Owner                                              | Question                                                                                                                             |
| -------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| High     | [Subscriptions](index.md#subscriptions): Schedules | What proves creation, phase application, release or supersession by End? Can withdrawal preserve the running agreement?              |
| High     | Subscriptions: Start                               | After interrupted Direct or Checkout creation, what proves settlement, continuation or expiry without a second charge?               |
| High     | Subscriptions: lifecycle                           | Which current facts establish restriction, restoration, cutoff, cancellation or termination despite delayed events?                  |
| High     | [One-time purchases](index.md#one-time-purchases)  | Can the Customer continue the original payment after interruption? What excludes a second collectible obligation?                    |
| Medium   | [Customers](index.md#customers)                    | Which defaults can Stripe actually charge? What happens after removal or Customer deletion?                                          |
| Medium   | [Invoices](index.md#invoices)                      | Can finalized events update display without extra reads? Which decisions need payment attribution despite stale or reordered events? |
| Medium   | [Customer Portal](index.md#stripe)                 | Which permitted external changes invalidate local assumptions? What evidence restores agreement state?                               |
| Low      | [Catalog](index.md#catalog)                        | Can verified Price mappings avoid another lookup or write?                                                                           |
| Low      | [Entitlements](index.md#entitlements-and-usage)    | Can local Jazz tests prove accounting and replay safety? Use Stripe only for missing provider facts.                                 |

## Test necessity

1. Record HEAD, staged, unstaged and untracked changes separately. Follow one public request through provider calls, local acceptance, notifications and recovery.
2. Identify the [required outcome](../lat.md/lat.md#document-ownership) and the assumption behind each extra read, write, callback or stored fact. Show what fails without it. One observation can support several decisions.
3. Check [Stripe contracts](../lat.md/interfaces/stripe.md) and official documentation against the repository API pin. Inspect comparable Better Auth Stripe paths. Cite revisions and functions. Compare simplicity, not correctness.
4. Compare costs for Synza, the host, the Customer and operators. Preserve consent, payment identity, access, accounting and replay safety. Distinguish routine recovery from exceptional uncertainty. Never infer permission to charge from missing evidence.
5. Stop if the evidence settles the decision. Otherwise state the competing outcomes and what each would change before requesting a sandbox experiment.

## Run an approved experiment

- Request approval for the specific environment, calls, resources and cleanup. Sandbox access does not authorize production access, credential changes, repository edits or a permanent harness.
- Confirm the isolated sandbox and test mode before any mutation. Stop if either is uncertain. Use synthetic data only. Never print keys, client secrets or payment links.
- Prefer Stripe CLI for reproducible requests. Use Stripe MCP for inspection only when its sandbox scope is verified. Do not assume it shares the CLI profile.
- Pin the request API version. Record the webhook version separately. Use test payment methods and a Test Clock where supported. Change one condition per run.
- Compare the actual resource and emitted events. A generated fixture does not prove delivery or event content. Delete or archive only resources created for the experiment. Report anything left behind.

## Increment 5 evidence

Reported provider experiments used flexible billing and a Test Clock. Requests used `2026-11-18.endive`. Retrieved events reported `2026-08-26.dahlia`. These observations do not verify Synza integration or pinned webhook rendering.

- A declined update preserved the source. The pending update and associated Invoice supported payment continuation. Payment applied the target.
- Expiry cleared the pending update and voided the Invoice. The finalized Invoice identified the target in this run. The expiry event lacked the previous pending update. No matching removal event was observed. Do not assume target metadata is always present.
- Stripe calculated credits and charges. Delayed cross-cycle payment kept the request-based anchor. Cancellation preserved pending payment in the tested cases. After payment, End remained set and the cutoff followed the applied cycle.

See [operation identity](../lat.md/interfaces/stripe.md#operation-identity-and-correlation) and [Invoice observations](../lat.md/domain/invoice.md#synchronize-invoice-observations). A display row does not prove payment. These experiments did not establish a need for permanent replacement Invoice storage.

## Report the decision

Give one row per assumption: required outcome, source or reproduction, observed result, remaining uncertainty and recommendation. Distinguish documented guarantees, sandbox observations, local tests and unverified behavior.

Recommend **keep**, **simplify**, **remove** or **defer**. Include a concrete failure case or explain why none applies. Compare logical transactions, reads, writes and Stripe calls where relevant. Label estimates. State which check would validate the change.

Report cleanup and blockers. Leave unverified checks open. Request approval before changing contracts, code or the [owning checklist item](index.md#work-method).
