/* Retain each distinct commercial agreement once, including its Feature terms. */
import { hash } from "node:crypto";

import { Array, Effect, Option } from "effect";
import type { JsonValue } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingReads } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { featureConflict } from "./declarations.ts";
import type { Plan } from "./declarations.ts";

// @lat: [[catalog#Publish and update Plans#Plan versions]]
export function prepareCatalog(plans: readonly Plan[], currency: Currency): Catalog {
  const entries = plans.map((plan) => {
    const prices =
      plan.prices
        ?.map((p) => JSON.stringify([p.interval, p.intervalCount ?? null, p.amountCents]))
        .sort() ?? [];

    const includes = plan.includes
      .map((f) =>
        JSON.stringify([
          f.id,
          f.kind,
          f.unit ?? null,
          f.limit?.toString() ?? null,
          f.reset ?? null,
        ]),
      )
      .sort();

    const terms = [plan.group ?? null, plan.prices ? currency : null, prices, includes];
    return { plan, commercialHash: hash("sha256", JSON.stringify(terms)) };
  });
  return { currency, entries };
}

export function findMatchingVersion(
  tx: BillingReads,
  tables: Pick<CatalogTables, "synza_plan_version">,
  entry: CatalogEntry,
) {
  return tx.one(matchingVersion(tables, entry));
}

function matchingVersion(tables: Pick<CatalogTables, "synza_plan_version">, entry: CatalogEntry) {
  return tables.synza_plan_version.where({
    planId: entry.plan.id,
    commercialHash: entry.commercialHash,
  });
}

// Keep each Plan ID paired with its hash. Separate IN filters also match
// retained versions whose terms happen to match another declared Plan.
export const matchingVersions = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Pick<typeof app, "union" | "synza_plan_version">,
  entries: readonly CatalogEntry[],
) {
  const versions = new Map<string, SynzaPlanVersion>();
  for (const batch of Array.chunksOf(entries, 32)) {
    const queries = batch.map((entry) => matchingVersion(tables, entry));
    const rows = yield* tx.all(queries.length === 1 ? queries[0] : tables.union(queries));
    for (const row of rows) versions.set(row.planId, row);
  }
  return versions;
});

// @lat: [[catalogPublication#Acceptance boundaries]]
export function acceptVersion(
  db: JazzDb,
  tables: CatalogTables,
  entry: CatalogEntry,
  currency: Currency,
) {
  const { plan, commercialHash } = entry;
  const planId = plan.id;
  const name = plan.name ?? null;

  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const match = yield* findMatchingVersion(tx, tables, entry);
      if (Option.isSome(match)) {
        const row = match.value;
        if (row.name !== name) yield* tx.update(tables.synza_plan_version, row.id, { name });

        return {
          planVersionId: row.id,
          version: row.version,
          nameChanged: (row.name ?? planId) !== (name ?? planId),
        };
      }

      const latest = yield* tx.one(
        tables.synza_plan_version.where({ planId }).orderBy("version", "desc").select("version"),
      );
      const version = Option.isSome(latest) ? latest.value.version + 1n : 1n;

      const row = yield* tx.insert(tables.synza_plan_version, {
        planId,
        version,
        name,
        commercialHash,
        groupId: plan.group ?? null,
        priceCurrency: plan.prices ? currency : null,
        prices:
          plan.prices?.map((p): JsonValue =>
            p.interval === "once"
              ? { interval: p.interval, amountCents: p.amountCents }
              : {
                  interval: p.interval,
                  intervalCount: p.intervalCount,
                  amountCents: p.amountCents,
                },
          ) ?? null,
      });

      if (plan.includes.length) {
        const features = yield* tx.all(
          tables.synza_feature.where({ featureId: { in: plan.includes.map((f) => f.id) } }),
        );

        for (const item of plan.includes) {
          const stored = features.find((f) => f.featureId === item.id);
          const conflict = featureConflict(item, stored, planId);
          if (conflict) return yield* conflict;

          const feature =
            stored ??
            (yield* tx.insert(tables.synza_feature, {
              featureId: item.id,
              kind: item.kind,
              unit: item.unit ?? null,
            }));
          yield* tx.insert(tables.synza_plan_feature, {
            planVersionId: row.id,
            synzaFeatureId: feature.id,
            limit: item.kind === "metered" ? BigInt(item.limit) : null,
            resetInterval: item.reset ?? null,
          });
        }
      }

      return { planVersionId: row.id, version, nameChanged: false };
    }),
  );
}

export interface Catalog {
  readonly currency: Currency;
  readonly entries: readonly CatalogEntry[];
}

export interface CatalogEntry {
  readonly plan: Plan;
  readonly commercialHash: string;
}

export type CatalogTables = Pick<
  typeof app,
  "synza_plan_version" | "synza_feature" | "synza_plan_feature"
>;
