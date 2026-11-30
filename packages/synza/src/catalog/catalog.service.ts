import { DateTime, Effect, Option } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";

import {
  CatalogValidationError,
  CatalogReadinessError,
  type CatalogEvaluation,
  type InclusionFields,
  decideVersion,
  type PlanDeclaration,
  type PlanFields,
  type RetainedPlanVersion,
  sameCommercialTerms,
  selectReadyVersions,
  validateCatalog,
  validateReadyVersionSelection,
} from "./catalog.model.ts";
import { readRetainedFeature, type CatalogTables } from "./catalog.storage.ts";

type Currency = "usd" | "eur";
type TaxTreatment = "inclusive" | "exclusive";
type CatalogOptions = {
  readonly plans: readonly PlanDeclaration[];
  readonly currency?: Currency | undefined;
  readonly taxTreatment?: TaxTreatment | undefined;
};

export function validateRetainedFeatures(
  db: JazzDb,
  tables: Pick<CatalogTables, "synza_features">,
  plans: readonly PlanDeclaration[],
) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const seen = new Set<string>();
      for (const plan of plans) {
        for (const feature of plan.includes) {
          if (seen.has(feature.id)) continue;
          yield* readRetainedFeature(tx, tables.synza_features, feature);
          seen.add(feature.id);
        }
      }
    }),
  );
}

const prepareOptions = Effect.fnUntraced(function* (options: CatalogOptions) {
  const plans = [...options.plans];
  const { currency = "usd", taxTreatment } = options;
  yield* Effect.try({
    try: () => {
      validateCatalog(plans);
      if (currency !== "usd" && currency !== "eur") {
        throw new CatalogValidationError("Invalid catalog currency.");
      }
      // @lat: [[catalog#Tax treatment]]
      if (
        plans.some((plan) => plan.price !== undefined) &&
        taxTreatment !== "inclusive" &&
        taxTreatment !== "exclusive"
      ) {
        throw new CatalogValidationError("Paid Plans require resolved tax treatment.");
      }
    },
    catch: (error) => {
      if (error instanceof CatalogValidationError) return error;
      throw error;
    },
  });

  return { plans, currency, taxTreatment };
});

/** Evaluate exact local versions without retaining rows or claiming publication work. */
export const evaluateCatalog = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogTables,
  options: CatalogOptions,
) {
  const { plans, currency, taxTreatment } = yield* prepareOptions(options);
  return yield* billingTransaction(db, (tx) =>
    prepareVersions(tx, tables, plans, currency, taxTreatment).pipe(
      Effect.map(
        ({ prepared }) =>
          prepared.map(({ plan, latest, decision }): CatalogEvaluation => ({
            planId: plan.id,
            version:
              decision.type === "createVersion" ? decision.version : decision.version.version,
            versionId: decision.type === "createVersion" ? null : decision.version.id,
            action: decision.type,
            publishedAt: decision.type === "createVersion" ? null : latest!.publishedAt,
            paid: plan.price !== undefined,
          })) as readonly CatalogEvaluation[],
      ),
    ),
  );
});

/** Retain exact local versions. This operation does not publish them or mark them purchase-ready. */
export const retainCatalogVersions = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogTables,
  options: CatalogOptions,
) {
  const { plans, currency, taxTreatment } = yield* prepareOptions(options);
  return yield* billingTransaction(db, (tx) =>
    retainVersions(tx, tables, plans, currency, taxTreatment),
  );
});

export function currentReadyVersions(db: JazzDb, tables: CatalogTables) {
  return billingTransaction(db, (tx) => tx.all(tables.synza_products)).pipe(
    Effect.map(selectReadyVersions),
  );
}

// @lat: [[catalog#Purchase version selection]]
// Accept the complete set so defaults can move without an invalid intermediate catalog.
export function acceptReadyVersions<E>(
  db: JazzDb,
  tables: CatalogTables,
  versions: readonly RetainedPlanVersion[],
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
      // Verify through the same transaction. Provider calls belong to preparation.
      const selected = rows.filter((row) => requestedVersionIds.has(row.id));
      for (const row of selected) {
        if (row.amountMinor !== null) yield* verifyPaidVersion(tx, row);
      }
      const error = validateReadyVersionSelection(rows, requestedVersionIds);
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

const prepareVersions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  plans: readonly PlanDeclaration[],
  currency: Currency,
  taxTreatment: TaxTreatment | undefined,
) {
  const {
    synza_features: features,
    synza_products: products,
    synza_product_features: inclusions,
  } = tables;
  const featureRowIds = new Map<string, string | null>();
  const prepared = [];

  for (const plan of plans) {
    for (const feature of plan.includes) {
      if (featureRowIds.has(feature.id)) continue;
      const existing = yield* readRetainedFeature(tx, features, feature);
      featureRowIds.set(feature.id, Option.isSome(existing) ? existing.value.id : null);
    }
  }

  for (const plan of plans) {
    const terms = {
      groupId: plan.group ?? null,
      isDefault: plan.isDefault,
      amountMinor: plan.price?.amountMinor ?? null,
      billingInterval: plan.price?.interval ?? null,
      currency: plan.price ? currency : null,
      taxTreatment: plan.price ? (taxTreatment ?? null) : null,
    };
    const name = plan.name ?? null;
    const desiredInclusions = new Map<string, Omit<InclusionFields, "featureId" | "planVersionId">>(
      plan.includes.map((feature) => [
        feature.id,
        feature.kind === "boolean"
          ? { limit: null, resetInterval: null, replacementPolicy: null }
          : {
              limit: BigInt(feature.limit),
              resetInterval: feature.reset,
              replacementPolicy: feature.replacementPolicy,
            },
      ]),
    );
    const latest = Option.getOrNull(
      yield* tx.one(products.where({ planId: plan.id }).orderBy("version", "desc")),
    );
    const comparable = latest && sameCommercialTerms(latest, terms);
    // A missing Feature cannot match a retained inclusion. Do not invent a row ID.
    const complete = plan.includes.every((feature) => featureRowIds.get(feature.id) !== null);
    const stored =
      comparable && complete ? yield* tx.all(inclusions.where({ planVersionId: latest.id })) : null;
    const retainedInclusions = new Map(
      [...desiredInclusions].flatMap(([featureId, inclusion]) => {
        const rowId = featureRowIds.get(featureId);
        return rowId ? [[rowId, inclusion] as const] : [];
      }),
    );
    const decision = decideVersion(latest, { name, terms, inclusions: retainedInclusions }, stored);
    prepared.push({ plan, latest, name, terms, desiredInclusions, decision });
  }
  return { featureRowIds, prepared };
});

const retainVersions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  plans: readonly PlanDeclaration[],
  currency: Currency,
  taxTreatment: TaxTreatment | undefined,
) {
  const { featureRowIds, prepared } = yield* prepareVersions(
    tx,
    tables,
    plans,
    currency,
    taxTreatment,
  );
  const {
    synza_features: features,
    synza_products: products,
    synza_product_features: inclusions,
  } = tables;
  const now = yield* DateTime.nowAsDate;
  const timestamps = { recordedAt: now, updatedAt: now };
  const versions: RetainedPlanVersion[] = [];
  for (const plan of plans) {
    for (const feature of plan.includes) {
      if (featureRowIds.get(feature.id) !== null) continue;
      const row = yield* tx.insert(features, {
        featureId: feature.id,
        kind: feature.kind,
        unit: feature.kind === "metered" ? feature.unit : null,
        ...timestamps,
      });
      featureRowIds.set(feature.id, row.id);
    }
  }
  for (const { plan, name, terms, desiredInclusions, decision } of prepared) {
    if (decision.type === "rename") {
      yield* tx.update(products, decision.version.id, { name, updatedAt: now });
    }
    if (decision.type !== "createVersion") {
      versions.push(decision.version);
      continue;
    }
    const row = yield* tx.insert(products, {
      planId: plan.id,
      version: decision.version,
      name,
      ...terms,
      ...timestamps,
    });
    for (const [featureId, inclusion] of desiredInclusions) {
      yield* tx.insert(inclusions, {
        planVersionId: row.id,
        featureId: featureRowIds.get(featureId)!,
        ...inclusion,
        ...timestamps,
      });
    }
    versions.push({ id: row.id, planId: plan.id, version: row.version });
  }
  return versions as readonly RetainedPlanVersion[];
});
