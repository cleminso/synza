import { Data, DateTime, Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import type {
  CatalogTables,
  PlanFields,
  RetainedPlanVersion,
} from "./retainCatalogVersions.command.ts";

export class CatalogReadinessError extends Data.TaggedError("CatalogReadinessError")<{
  readonly code: "CONFLICT" | "INVALID_EVIDENCE";
  readonly message: string;
}> {}

/** Return the highest accepted ready version for each logical Plan. */
export function currentReadyVersions(db: JazzDb, tables: CatalogTables) {
  return billingTransaction(db, (tx) => tx.all(tables.synza_products)).pipe(
    Effect.map(selectReadyVersions),
  );
}

export function selectReadyVersions<A extends RetainedPlanVersion & { publishedAt: Date | null }>(
  rows: readonly A[],
) {
  return [...highestVersionByPlan(rows.filter((row) => row.publishedAt !== null)).values()];
}

// @lat: [[catalog#Purchase version selection]]
// Completion order must not make an older version current.
function highestVersionByPlan<A extends RetainedPlanVersion>(rows: readonly A[]) {
  const highestVersions = new Map<string, A>();
  for (const row of rows) {
    const previous = highestVersions.get(row.planId);
    if (!previous || row.version > previous.version) highestVersions.set(row.planId, row);
  }
  return highestVersions;
}

// @lat: [[catalog#Purchase version selection]]
// Accept the set together so a default can move between Plans without an invalid intermediate catalog.
export function acceptReadyVersions<E>(
  db: JazzDb,
  tables: CatalogTables,
  versions: readonly RetainedPlanVersion[],
  // Read retained provider proof through this transaction. Never call a provider from this callback.
  verifyPaidVersion: (
    tx: JazzTransaction,
    version: PlanFields & { id: string },
  ) => Effect.Effect<void, E>,
) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const rows = yield* tx.all(tables.synza_products);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const requestedVersionIds = new Set<string>();
      // Preserve request order and duplicates, but return identities from retained state.
      const accepted: RetainedPlanVersion[] = [];
      for (const { id } of versions) {
        const row = byId.get(id);
        if (!row) {
          return yield* new CatalogReadinessError({
            code: "INVALID_EVIDENCE",
            message: "A retained Plan version is missing.",
          });
        }
        requestedVersionIds.add(id);
        accepted.push({ id: row.id, planId: row.planId, version: row.version });
      }
      // Verify and update each stored row once, even when the request repeats its ID.
      const selected = rows.filter((row) => requestedVersionIds.has(row.id));
      for (const row of selected) {
        if (row.amountMinor !== null) yield* verifyPaidVersion(tx, row);
      }
      const error = validateResultingCurrentVersions(rows, requestedVersionIds);
      if (error) return yield* error;
      const now = yield* DateTime.nowAsDate;
      for (const row of selected) {
        if (row.publishedAt === null) {
          yield* tx.update(tables.synza_products, row.id, { publishedAt: now, updatedAt: now });
        }
      }
      return accepted as readonly RetainedPlanVersion[];
    }),
  );
}

// @lat: [[catalog#Purchase version selection]]
// Check defaults across the resulting current versions, not historical or unfinished versions.
function validateResultingCurrentVersions(
  rows: readonly (PlanFields & { id: string })[],
  requestedVersionIds: ReadonlySet<string>,
): CatalogReadinessError | undefined {
  const resultingCurrentVersions = highestVersionByPlan(
    rows.filter((row) => row.publishedAt !== null || requestedVersionIds.has(row.id)),
  );
  const defaults = new Set<string>();
  for (const row of resultingCurrentVersions.values()) {
    if (!row.isDefault) continue;
    if (row.groupId === null || defaults.has(row.groupId)) {
      return new CatalogReadinessError({
        code: "CONFLICT",
        message: "Ready Plans would have conflicting Group defaults.",
      });
    }
    defaults.add(row.groupId);
  }
}
