# Synza documentation

Lat defines Synza's required behavior. Topic contracts own the rules; guides and references explain or connect them. A contract does not prove implementation.

## Contents

Start with the view that answers your question.

- [Views](#views)
- [References](#references)
- [Document ownership](#document-ownership)
- [Document format](#document-format)

## Views

The four views describe one billing model. Each rule has one owner; other views link to it.

- [[domain|Domain]] — Valid relationships, decisions, and business outcomes.
- [[journeys|Journeys]] — Actors, sequences, and examples applying linked rules.
- [[architecture|Architecture]] — Enforcement, authority, execution, and compatibility.
- [[interfaces|Interfaces]] — Caller/provider behavior, requests, results, and failures.

For integration, start with [[cli|CLI setup]] and [[runtime|Runtime configuration and lifecycle]]. Follow [[boundaries|Boundaries]], [[storage|Storage]], and [[deployment|Deployment]] for responsibilities, authority, and execution support.

## References

References explain concepts, current declarations, and coverage. They do not add billing rules.

- [Glossary](../GLOSSARY.md) — Domain terms.
- [[anatomy|Synza anatomy]] — Server-owned libraries, typed SDKs, billing execution and change impact.
- [[cookbook|Implementation cookbook]] — Engineering defaults and reference operations, not additional requirements.
- [[workflow|Workflow coverage]] — Outcome summaries and rule owners.
- [[data-model|Data model]] — Billing concepts, current record declarations, and rule owners.
- **Stripe** — [[stripe#Provider references|Provider constraints, facts, and evidence limits]].
- [[ideas|Ideas and proposals]] — Proposed and deferred scope, not approved contracts.

## Document ownership

Contracts define required behavior. `todo.md/` records implementation work, with links to contracts.

Domain contracts define observable outcomes and commercial invariants. Architecture contracts define enforcement and coordination. Interface contracts define interactions with callers and providers.

Require a specific mechanism only when a simpler alternative would violate a named guarantee. Independent decisions do not imply separate transactions, reads, writes or execution paths.

Keep approved rules, guarantees, scenarios, rationale, compatibility constraints, and exclusions in their owning topics. Unapproved proposals stay in the conversation, except existing proposal references.

Code does not approve a rule. Changed requirements do not inherit verification from old tests. Source/test contract citations are optional; use them only for matching, implemented, and checked behavior.

## Document format

Use glossary terms and terse sentences. Keep indexes focused on navigation.

- Start each heading with a descriptive paragraph of at most 250 characters.
- Use wiki links between contracts instead of repeating rules.
- Run `lat check` after edits. It checks structure and references, not business correctness.
