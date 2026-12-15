---
name: translate-errors-at-the-boundary
subject: Code that maps internal failures to public errors.
requirement: Keep internal failure tags until the public boundary. Apply the
  public error contract there. Do not use a shared public code to decide
  how an internal operation should recover.
purpose: Let internal callers choose the correct response without coupling
  recovery to the public API.
---

Two failures can share a public code. For example, a caller can inspect stored purchases after uncertain preparation but continue by purchase ID after uncertain acceptance. Both can map to `OUTCOME_UNKNOWN`.
