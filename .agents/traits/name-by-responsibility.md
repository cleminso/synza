---
name: name-by-responsibility
subject: Naming files, functions and types across Synza packages.
requirement: Use the same name for the same responsibility. Prefer the domain
  term when it distinguishes the work.
purpose: Let callers distinguish local reads, provider requests and acceptance.
---

Choose the [owner](organize-by-business-responsibility.md) first. Name the file
relative to its folder. These are defaults, not a directory template.

| File | Responsibility |
| --- | --- |
| `operations.ts` | Coordinate one or more public commands. |
| `input.ts` | Decode and validate inputs only. |
| `contracts.ts` | Define inputs, results and public failures together. |
| `read.ts` | Query local state and build read models. |
| `provider.ts` | Connect a provider and coordinate its work. |
| `requests.ts` | Send external API requests. |
| `discovery.ts` | Locate missing external resources or establish their origin. |
| `verification.ts` | Check evidence against the agreement. |
| `acceptance.ts` | Commit a business outcome. |
| `mappings.ts` | Maintain local associations with external identities. |

Use a business noun for a distinct concept, such as `catalog/prices.ts` or
`purchase/terms.ts`. Do not split a module just to match another folder.

Choose the verb by what the caller receives:

- `get` or `list` exposes a public query. `read` loads local facts.
- `retrieve` fetches a known external resource. `find` searches for a match.
- `resolve` selects an identity or resource from available evidence.
  `discover` investigates missing identity or origin.
- `prepare` establishes prerequisites. `verify` checks whether evidence suffices.
- `record` persists supporting facts. `accept` commits the business outcome.

Name types by role. Use `EligibilityRequest` rather than `Request` when HTTP
requests also exist. Keep short names such as `Intent`, `Session` and `Tables`
when the caller cannot confuse them. Check names at imports and call sites.
