# Synza documentation

These documents describe Synza through linked views of one billing model. This index guides navigation and writing; topic contracts own detailed rules.

## Table of contents

Start with the view that answers your question.

- [Views](#views)
- [Writing rules](#writing-rules)
- [Planning notes](#planning-notes)
- [Example: Report usage](#example-report-usage)

## Views

Read the [glossary](../GLOSSARY.md) for language, then follow the relevant view and its linked contracts.

- [[domain|Domain]] — Valid relationships, decisions, and business outcomes.
- [[journeys|Journeys]] — Actors, goals, sequences, and continuation.
- [[architecture|Architecture]] — Responsibility, authority, and execution guarantees.
- [[interfaces|Interfaces]] — Host and provider integration contracts.

For Synza and Jazz integration, start with [[setup#Integration configuration and lifecycle#First principles|First principles]] and [[setup|Setup and lifecycle]]. Follow [[storage|Storage]] for database choices and [[deployment|Deployment]] for execution placement and verification status.

For new behavior, start with domain rules, then trace the journey, architecture, and interfaces. These views do not prescribe source folders or DDD bounded contexts.

## Writing rules

Give each rule one owning topic. Other views link to it.

- Follow the owning view's index before writing a topic page.
- Use glossary terms and terse, direct sentences.
- Separate agreed contracts, proposals, and open decisions. Confirm ambiguity before implementation.
- Settle ownership, security boundaries, and accepted billing behavior before implementation depends on them. Reopen them when evidence requires it, with explicit approval.
- Reserve open decisions for choices that change behavior or responsibilities. Keep API research and representation work separate; escalate only when they change the contract.
- Distinguish requirements, implementation, and verified behavior; a written rule is not proof.
- Start each heading with a short descriptive paragraph of at most 250 characters.
- Use wiki links between contracts and `@lat:` references from relevant source or verification code when it exists.
- Link document between each other rather then repeat rules.
- Keep indexes focused on guidance and navigation. Put topic rules in topic pages and temporary work outside the contract views.
- Run `lat check` after edits. It checks document structure and references, not business correctness.

## Planning notes

These existing notes are inputs to the refactor. Confirm their proposals in the owning contracts before treating them as implementation requirements.

- [[ddd|DDD]] — Domain-first design direction and trade-offs.
- [[ideas|Ideas and proposals]] — Proposed integrations and deferred ideas, with explicit status; not agreed feature contracts.

## Example: Report usage

Each view answers a different question about the same operation.

- Domain: which entitlements contribute, allocation rules, replay meaning, and valid outcomes.
- Journey: authorize → evaluate → accept → return; explain uncertain outcomes.
- Architecture: host authorizes; Synza decides; Jazz accepts related writes atomically.
- Interface: request identity, feature, amount, result, and failures.
