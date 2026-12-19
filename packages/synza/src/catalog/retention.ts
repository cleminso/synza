/* Reuse commercial terms or retain a complete new version with its inclusions. */
import { Data, Effect, Option } from "effect";
import type { JsonValue } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { compareFeature } from "./declarations.ts";
import { findVersion } from "./versions.ts";
import type { Catalog, CatalogEntry } from "./versions.ts";

// @lat: [[publishCatalog#Publish offers]]
export const retainCatalog = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogApp,
  { entries, currency }: Catalog,
) {
  if (entries.some(({ plan }) => plan.includes.length))
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const features = yield* readFeatures(tx, tables, entries);
        for (const { plan } of entries) {
          for (const item of plan.includes) {
            const existing = features.get(item.id);
            if (!existing) continue;
            const comparison = compareFeature(item, existing, plan.id);
            if (comparison !== "match") return yield* comparison;
          }
        }
      }),
    );

  return yield* Effect.forEach(entries, (entry) =>
    retainPlanVersion(db, tables, entry, currency).pipe(Effect.result),
  );
});

// @lat: [[storage#Jazz transaction acceptance]]
const retainPlanVersion = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogApp,
  entry: CatalogEntry,
  currency: Currency,
) {
  const { plan } = entry;
  // Jazz returns the callback value only after the authority verdict. Keep
  // the attempted identity if the wait fails, without resubmitting it.
  let attempted = Option.none<SynzaPlanVersion>();
  const row = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attempted = Option.none();
      const version = yield* retainPlanInTransaction(tx, tables, entry, currency);
      attempted = Option.some(version);
      return version;
    }),
  ).pipe(
    Effect.mapError((error) => {
      if (error._tag !== "AcceptanceUnknown" || Option.isNone(attempted)) {
        return error;
      }

      const { id, version } = attempted.value;
      return new UncertainRetention({
        planId: plan.id,
        planVersionId: id,
        version,
        cause: error.cause,
      });
    }),
  );

  return {
    planVersionId: row.id,
    version: row.version,
    nameChanged: (row.name ?? plan.id) !== (plan.name ?? plan.id),
  };
});

// @lat: [[catalogPublication#Acceptance boundaries]]
const retainPlanInTransaction = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogApp,
  entry: CatalogEntry,
  currency: Currency,
) {
  const { plan, commercialHash } = entry;
  const existing = Option.getOrUndefined(yield* findVersion(tx, tables, entry));
  if (existing) {
    // This is the declared name, not a receipt for a provider update.
    if (existing.name !== (plan.name ?? null))
      yield* tx.update(tables.synza_plan_version, existing.id, { name: plan.name ?? null });
    return existing;
  }
  const latest = yield* tx.one(
    tables.synza_plan_version
      .where({ planId: plan.id })
      .orderBy("version", "desc")
      .select("version"),
  );

  const prices = plan.prices?.map(({ interval, amountCents, intervalCount }): JsonValue => {
    if (interval === "once") return { interval, amountCents };
    return { interval, amountCents, intervalCount };
  });

  const version = yield* tx.insert(tables.synza_plan_version, {
    planId: plan.id,
    version: Option.isSome(latest) ? latest.value.version + 1n : 1n,
    name: plan.name ?? null,
    groupId: plan.group ?? null,
    commercialHash,
    priceCurrency: plan.prices ? currency : null,
    prices: prices ?? null,
  });
  for (const item of plan.includes) {
    const existing = yield* tx.one(tables.synza_feature.where({ featureId: item.id }));
    if (Option.isSome(existing)) {
      const comparison = compareFeature(item, existing.value, plan.id);
      if (comparison !== "match") return yield* comparison;
    }
    const feature = Option.isSome(existing)
      ? existing.value
      : yield* tx.insert(tables.synza_feature, {
          featureId: item.id,
          kind: item.kind,
          unit: item.unit ?? null,
        });
    yield* tx.insert(tables.synza_plan_feature, {
      planVersionId: version.id,
      featureId: feature.id,
      limit: item.kind === "metered" ? BigInt(item.limit) : null,
      resetInterval: item.reset ?? null,
    });
  }
  return version;
});

export const readFeatures = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogApp,
  entries: readonly CatalogEntry[],
) {
  const ids = new Set(entries.flatMap(({ plan }) => plan.includes.map((item) => item.id)));
  const rows = ids.size
    ? yield* tx.all(tables.synza_feature.where({ featureId: { in: [...ids] } }))
    : [];
  return new Map(rows.map((row) => [row.featureId, row]));
});

export type CatalogApp = Pick<
  typeof app,
  "synza_feature" | "synza_plan_version" | "synza_plan_feature"
>;

class UncertainRetention extends Data.TaggedError("UncertainRetention")<{
  planId: string;
  planVersionId: string;
  version: bigint;
  cause: AcceptanceUnknown["cause"];
}> {}
