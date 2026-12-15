---
name: carry-typed-recovery-context
subject: Errors that callers use to resume, reconcile, or diagnose an operation.
requirement: Preserve the available identifiers and evidence needed for recovery
  in typed fields. Derive messages from those fields. Keep relevant causes
  available for private inspection without exposing them in public responses
  or routine diagnostics.
purpose: Let callers identify the original operation without parsing prose
  or disclosing sensitive data.
---

If acceptance is uncertain and the purchase ID is known, keep `purchaseId` on the error. A formatted `subject` string is not a substitute. Check what serialization reveals, not only the displayed message.
