---
name: explain-file-purpose
subject: The opening comment of a hand-written Synza source file.
requirement: Start the file with one short sentence that names the decision
  or task it owns. Use an active verb and the domain's terms.
applicability: Exclude tests and generated files. For this opening sentence
  only, this Synza preference takes precedence over explain-surprises-not-statements.
purpose: Let a developer confirm they opened the right file before reading imports.
---

Use `/* Determine what the Customer bought. */` for purchase terms.
`/* Purchase terms. */` only repeats the filename.
