# Read-only billing summaries

Consider optional client sync for plan and usage displays. Keep authoritative billing decisions on the server.

This idea is outside the current implementation scope and is not a feature commitment or design blocker.

Sync only authorized summaries, not internal billing records. Cached data must not approve purchases, grant access, or authorize allowance consumption. A cached display is not offline authorization.

No schema, permission policy, sync API, or freshness contract is selected. Define account isolation, stale-data behavior, and cache cleanup before adding this feature. Current [[authorization#Native data access|server-only billing access]] remains unchanged.
