# Domain-driven documentation

Define Synza from business meaning and required outcomes. Choose implementation mechanisms to enforce those contracts, not to define them.

- Use glossary terms consistently. Add a distinction only when the business needs it.
- Start with the actor's goal, relevant facts, invariant, and accepted or refused outcome.
- Assign each rule one authoritative topic. Other views link to it.

Connect four views of the same model:

- **Domain:** valid relationships, decisions, invariants, and outcomes.
- **Journeys:** actor-to-outcome sequences, branches, and partial outcomes.
- **Architecture:** responsibilities and mechanisms, including authority, atomicity, resource ownership, and recovery.
- **Interfaces:** caller obligations, inputs, results, failures, and uncertainty.

Develop these views together. Use concrete examples and failure cases to expose missing rules or boundaries. Revisit earlier decisions when necessary.

Separate unresolved policy from implementation and verification work. Escalate technical constraints when they require changing agreed behavior or responsibility.

Choose code structure from the contracts. DDD requires neither a fixed package layout nor classes, event sourcing.

Follow [[lat]] for navigation and each view index for writing rules.

## Reference projects

Derive the data model from Synza's domain contracts. Use reference projects only for the purposes below.

- Use Better Auth as the developer-experience reference.
- Synza-v2's integrity work is evidence, not an implementation template.
- The unfinished legacy demo is broken and is not verification evidence.

## Example: prevent duplicate consumption

A host retries a usage report after losing the response. Each view answers a different question about the same rule.

- **Domain:** [[allowances#Report identity and replay]] owns the rule: identical retries return the original decision without consuming again.
- **Journey:** [[reportUsage#Retry and failure]] shows retrying the same report without repeating application work.
- **Architecture:** [[storage#Report acceptance]] defines atomic acceptance of accounting changes and lasting replay evidence.
- **Interface:** [[billingApi#Allowance checks and reporting]] defines report identity and inputs; [[billingApi#Allowance results]] and [[billingApi#Shared errors]] define results and errors.

Each view links to the rule's owner instead of redefining it. These documents describe required behavior, not proof of implementation.
