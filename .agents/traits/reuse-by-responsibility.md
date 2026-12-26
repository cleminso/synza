---
name: reuse-by-responsibility
subject: Operations that share a decision, validation rule or projection.
requirement: Reuse the rule's owner directly or compose existing operations
  when the required evidence and failure meaning match. Keep distinct
  decisions separate even when their results have the same fields.
  Extract a helper only if it takes a responsibility away from callers.
purpose: Give each commercial rule one owner without weakening caller guarantees.
---

For example, Activity and Subscription commands share the billing interval
check. Activity reports an unknown interval as `null`. A command rejects
an invalid interval. Share the check, not the response to failure.
