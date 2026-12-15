---
name: order-code-top-down
subject: Order of operations and supporting declarations in a source file.
requirement: Present the main workflow before supporting details so a reader
  can follow the decisions without reading helper implementations first.
  Keep declarations earlier when initialization or type inference requires it.
purpose: Let a developer understand what happens before learning how it works.
---

For a purchase, can you see how the command selects start or resume before
reading about storage or Stripe? For a policy, can you identify the decision
before reading the individual checks?

A typical operation file reads in this order:

```ts
/* File purpose. */

// Imports
// Main operation
// Supporting operations
// Pure decisions
// Supporting types and errors
```

Use this as a reading order, not a required template.
Do not add section comments or empty sections.
Adapt the order for schema, configuration and type-only files.
