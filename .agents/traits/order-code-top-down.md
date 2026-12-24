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

Use the same reading principle for schema, configuration and type-only files.
Do not add section comments or empty sections to match a template.
