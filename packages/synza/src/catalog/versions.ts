/* Identify and atomically accept a Plan's normalized commercial terms. */
import { hash } from "node:crypto";

import { Effect, Option } from "effect";
import type { JsonValue } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingReads } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { featureConflict } from "./declarations.ts";
import type { Plan } from "./declarations.ts";

export interface Catalog {
  readonly currency: Currency;
  readonly entries: readonly CatalogEntry[];
}

export interface CatalogEntry {
  readonly plan: Plan;
  readonly commercialHash: string;
}

export function prepareCatalog(plans: readonly Plan[], currency: Currency): Catalog {
  return {
    currency,
    entries: plans.map((plan) => ({ plan, commercialHash: hashCommercialTerms(plan, currency) })),
  };
}

export function declaredPlan(catalog: Catalog, planId: string) {
  return catalog.entries.find(({ plan }) => plan.id === planId);
}

// @lat: [[catalog#Choose default Plans]]
export function defaultPlan(catalog: Catalog, groupId: string) {
  return catalog.entries.find(({ plan }) => plan.default && plan.group === groupId);
}

export type CatalogTables = Pick<
  typeof app,
  "synza_feature" | "synza_plan_version" | "synza_plan_feature"
>;

// @lat: [[catalogPublication#Continuation and concurrency]]
export const acceptVersion = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogTables,
  entry: CatalogEntry,
  currency: Currency,
) {
  const { plan } = entry;
  const name = plan.name ?? null;

  // Jazz withholds the callback result on response loss. Only the last attempt can be uncertain.
  let attempted: { planVersionId: string; version: bigint } | undefined;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attempted = undefined;
      const match = yield* findMatchingVersion(tx, tables, entry);
      const row = Option.isSome(match)
        ? match.value
        : yield* insertVersion(tx, tables, entry, currency);
      if (row.name !== name) yield* tx.update(tables.synza_plan_version, row.id, { name });

      attempted = { planVersionId: row.id, version: row.version };
      return { ...attempted, nameChanged: (row.name ?? plan.id) !== (name ?? plan.id) };
    }),
  ).pipe(
    Effect.mapError((error) =>
      error._tag === "AcceptanceUnknown"
        ? ({ _tag: error._tag, cause: error.cause, attempted } as const)
        : error,
    ),
  );
});

// @lat: [[catalogPublication#Acceptance boundaries]]
const insertVersion = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  { plan, commercialHash }: CatalogEntry,
  currency: Currency,
) {
  const latest = yield* tx.one(
    tables.synza_plan_version
      .where({ planId: plan.id })
      .orderBy("version", "desc")
      .select("version"),
  );

  const prices = plan.prices?.map(({ interval, amountCents, intervalCount }): JsonValue =>
    interval === "once" ? { interval, amountCents } : { interval, amountCents, intervalCount },
  );
  const version = yield* tx.insert(tables.synza_plan_version, {
    planId: plan.id,
    version: Option.isSome(latest) ? latest.value.version + 1n : 1n,
    name: plan.name ?? null,
    groupId: plan.group ?? null,
    commercialHash,
    priceCurrency: plan.prices ? currency : null,
    prices: prices ?? null,
  });
  if (!plan.includes.length) return version;

  const features = yield* readFeatures(
    tx,
    tables,
    plan.includes.map((item) => item.id),
  );
  for (const item of plan.includes) {
    const existing = features.get(item.id);
    const conflict = featureConflict(item, existing, plan.id);
    if (conflict) return yield* conflict;

    const feature =
      existing ??
      (yield* tx.insert(tables.synza_feature, {
        featureId: item.id,
        kind: item.kind,
        unit: item.unit ?? null,
      }));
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
  tables: CatalogTables,
  ids: string[],
) {
  const rows = yield* tx.all(tables.synza_feature.where({ featureId: { in: ids } }));
  return new Map(rows.map((row) => [row.featureId, row]));
});

// @lat: [[catalog#Publish and update Plans#Plan versions]]
function hashCommercialTerms(plan: Plan, currency: Currency) {
  const choices = (plan.prices ?? [])
    .map((price) =>
      JSON.stringify([price.interval, price.intervalCount ?? null, price.amountCents]),
    )
    .sort();
  const includes = plan.includes
    .map((item) =>
      JSON.stringify([
        item.id,
        item.kind,
        item.unit ?? null,
        item.limit?.toString() ?? null,
        item.reset ?? null,
      ]),
    )
    .sort();
  return hash(
    "sha256",
    JSON.stringify([plan.group ?? null, plan.prices ? currency : null, choices, includes]),
  );
}

export function findMatchingVersion(
  tx: BillingReads,
  tables: Pick<typeof app, "synza_plan_version">,
  { plan, commercialHash }: CatalogEntry,
) {
  // Serializable retention enforces uniqueness. The composite index only serves the lookup.
  return tx.one(tables.synza_plan_version.where({ planId: plan.id, commercialHash }));
}
