# Core and Stripe implementation review

For Subscription implementation, use the [refactor handoff](subscriptionRefactor.md#fresh-session-prompt). This guide is for the separate read-only [Phase 2 review](index.md#phase-2-core-and-stripe-review) after Subscription behavior and provider ownership align with [Lat](../lat.md/lat.md).

## Contents

- [Fresh session prompt](#fresh-session-prompt)
- [Compare workflows](#compare-workflows)
- [Review the implementation](#review-the-implementation)
- [Report findings](#report-findings)

## Fresh session prompt

> Review one Synza workflow read-only. Start with the approved Lat contracts. Design the smallest correct sequence before reading the implementation. Compare it with the actual path through acceptance. Show what each extra step protects and what would fail without it. Preserve authorization, financial safety, access and accounting. Do not edit files or contact external providers.

## Compare workflows

1. Select a public command and its [owning contracts](../lat.md/domain/domain.md#responsibility-map). State the accepted outcome, forbidden effects and required evidence.
2. Sketch success, refusal and uncertain outcomes. Include retries and competing events where they change the decision. Keep commercial decisions and acceptance in Core. Stripe executes provider operations and verifies evidence.
3. Record the Git baseline and separate staged, unstaged and untracked changes. Trace the actual command through authorization, provider work, Jazz acceptance and notifications. Compare the sequences before reviewing individual helpers.
4. For each extra read, stored fact, callback or recovery step, identify the consumer and the failure a simpler path permits. Check callers, tests, Todo and Git history. Distinguish reproduced failures from assumptions. Use the [Stripe audit](stripeAudit.md) for unresolved provider facts.
5. Count logical reads, writes, transactions and remote requests on representative paths. Separate measurements from estimates and logical calls from round trips. Repeat on the same paths after any approved change.

## Review the implementation

Use the [project review questions](../.agents/review.md) on the retained workflow.

- **Ownership:** Do names and control flow expose the commercial decision? Keep it pure. Keep transaction facts local and retry identity separate. Share rules only when their failure contracts match.
- **Effect:** Prefer explicit dependencies. Require a concrete composition or lifetime need for services and Layers. Check scoped cleanup, interruption, typed failures and safe public errors.
- **TypeScript:** Prefer ordinary types and explicit bindings. Check Promise and Effect parity, literal inference and workspace Quick Info at public call sites.
- **Tests:** Check outcomes, preserved state and forbidden effects. Identify which credible failure each test catches. Separate local Jazz, provider doubles and live evidence.

## Report findings

For each finding, cite the contract and caller. Recommend **keep**, **simplify** or **remove**. State the failure or maintenance cost, expected savings and remaining uncertainty. Flag conflicting requirements instead of changing behavior.

Request approval before edits. Record confirmed gaps under the [owning capability](index.md), not in a second backlog.
