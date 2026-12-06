import { Data, DateTime, Effect, Option } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";

import {
  CatalogValidationError,
  type PlanDeclaration,
  type BillingInterval,
  type ResetInterval,
  validateCatalog,
} from "./declarations.ts";

type Currency = "usd" | "eur";
type TaxTreatment = "inclusive" | "exclusive";
export type PlanFields = {
  planId: string;
  version: bigint;
  name: string | null;
  groupId: string | null;
  isDefault: boolean;
  amountMinor: bigint | null;
  currency: Currency | null;
  billingInterval: BillingInterval | null;
  taxTreatment: TaxTreatment | null;
  publishedAt: Date | null;
};
export type InclusionFields = {
  planVersionId: string;
  featureId: string;
  limit: bigint | null;
  resetInterval: ResetInterval | null;
};
export type RetainedPlanVersion = {
  readonly id: string;
  readonly planId: string;
  readonly version: bigint;
};
export type CatalogEvaluation = {
  readonly planId: string;
  readonly version: bigint;
  readonly versionId: string | null;
  readonly action: "createVersion" | "rename" | "keep";
  readonly publishedAt: Date | null;
  readonly paid: boolean;
};
type CommercialTerms = Pick<
  PlanFields,
  "groupId" | "isDefault" | "amountMinor" | "currency" | "billingInterval" | "taxTreatment"
>;
type InclusionTerms = Omit<InclusionFields, "planVersionId" | "featureId">;
export type CommercialTermsState =
  | { readonly kind: "free" }
  | {
      readonly kind: "recurring";
      readonly amountMinor: bigint;
      readonly currency: Currency;
      readonly billingInterval: BillingInterval;
      readonly taxTreatment: TaxTreatment;
    };

// @lat: [[catalog#Pricing, currency, and amount units]], [[catalog#Tax treatment]]
// Partial paid fields are invalid evidence, not a Free offer.
export function decodeCommercialTerms(terms: CommercialTerms): CommercialTermsState {
  if (
    terms.amountMinor === null &&
    terms.currency === null &&
    terms.billingInterval === null &&
    terms.taxTreatment === null
  )
    return { kind: "free" };
  if (
    typeof terms.amountMinor !== "bigint" ||
    terms.amountMinor <= 0n ||
    (terms.currency !== "usd" && terms.currency !== "eur") ||
    (terms.billingInterval !== "month" && terms.billingInterval !== "year") ||
    (terms.taxTreatment !== "inclusive" && terms.taxTreatment !== "exclusive")
  )
    throw new CatalogValidationError("Invalid retained commercial terms.");
  return {
    kind: "recurring",
    amountMinor: terms.amountMinor,
    currency: terms.currency,
    billingInterval: terms.billingInterval,
    taxTreatment: terms.taxTreatment,
  };
}
type FeatureFields = { featureId: string; kind: "boolean" | "metered"; unit: string | null };
type CatalogTable<
  Fields,
  Optional extends keyof Fields,
  Filter,
  Query = QueryBuilder<Fields & { id: string }>,
> = TableProxy<
  Fields & { id: string },
  Omit<Fields, Optional> & Partial<Pick<Fields, Optional>>
> & { where(filter: Filter): Query };

// Keep generated relation metadata without coupling to unrelated host tables.
export type CatalogTables = {
  synza_features: CatalogTable<FeatureFields, "unit", { featureId: string }>;
  synza_products: QueryBuilder<PlanFields & { id: string }> &
    CatalogTable<
      PlanFields,
      Exclude<keyof PlanFields, "planId" | "version">,
      { planId: string } | { id: string },
      QueryBuilder<PlanFields & { id: string }> & {
        orderBy(column: "version", direction: "desc"): QueryBuilder<PlanFields & { id: string }>;
      }
    >;
  synza_product_features: CatalogTable<
    InclusionFields,
    "limit" | "resetInterval",
    { planVersionId: string }
  >;
};

export class CatalogReadinessError extends Data.TaggedError("CatalogReadinessError")<{
  readonly code: "CONFLICT" | "INVALID_EVIDENCE";
  readonly message: string;
}> {}

/** Return the highest accepted ready version for each logical Plan. */
export function selectReadyVersions<A extends RetainedPlanVersion & { publishedAt: Date | null }>(
  rows: readonly A[],
) {
  return [...highestVersionByPlan(rows.filter((row) => row.publishedAt !== null)).values()];
}

// @lat: [[catalog#Purchase version selection]]
// Check the resulting current versions, not historical or unfinished defaults.
export function validateReadyVersionSelection(
  rows: readonly (PlanFields & { id: string })[],
  requestedVersionIds: ReadonlySet<string>,
): CatalogReadinessError | undefined {
  const resulting = highestVersionByPlan(
    rows.filter((row) => row.publishedAt !== null || requestedVersionIds.has(row.id)),
  );
  const defaults = new Set<string>();
  for (const row of resulting.values()) {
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

// @lat: [[catalog#Version publication]]
// Exact terms remain fixed for assignments. Display names may change in place.
export function decideVersion(
  latest: (PlanFields & { id: string }) | null,
  desired: {
    readonly name: string | null;
    readonly sameCommercialTerms: boolean;
    readonly inclusions: ReadonlyMap<string, InclusionTerms>;
  },
  stored: readonly InclusionFields[] | null,
) {
  if (
    !latest ||
    !desired.sameCommercialTerms ||
    !stored ||
    !sameInclusions(stored, desired.inclusions)
  ) {
    return { type: "createVersion", version: (latest?.version ?? 0n) + 1n } as const;
  }
  const version = { id: latest.id, planId: latest.planId, version: latest.version };
  return { type: latest.name === desired.name ? "keep" : "rename", version } as const;
}

export function sameCommercialTerms(left: CommercialTerms, right: CommercialTerms) {
  return (
    left.groupId === right.groupId &&
    left.isDefault === right.isDefault &&
    left.amountMinor === right.amountMinor &&
    left.currency === right.currency &&
    left.billingInterval === right.billingInterval &&
    left.taxTreatment === right.taxTreatment
  );
}

function sameInclusions(
  stored: readonly InclusionFields[],
  desired: ReadonlyMap<string, InclusionTerms>,
) {
  if (stored.length !== desired.size) return false;
  const seen = new Set<string>();
  for (const { featureId, limit, resetInterval } of stored) {
    if (seen.has(featureId)) return false;
    const inclusion = desired.get(featureId);
    if (!inclusion) return false;
    if (limit !== inclusion.limit || resetInterval !== inclusion.resetInterval) return false;
    seen.add(featureId);
  }
  return true;
}

function highestVersionByPlan<A extends RetainedPlanVersion>(rows: readonly A[]) {
  const highest = new Map<string, A>();
  for (const row of rows) {
    const previous = highest.get(row.planId);
    if (!previous || row.version > previous.version) highest.set(row.planId, row);
  }
  return highest;
}

export function readRetainedFeature(
  tx: JazzTransaction,
  features: CatalogTables["synza_features"],
  feature: PlanDeclaration["includes"][number],
) {
  return tx.one(features.where({ featureId: feature.id })).pipe(
    Effect.filterOrFail(
      (existing) =>
        Option.isNone(existing) ||
        (existing.value.kind === feature.kind &&
          existing.value.unit === (feature.kind === "metered" ? feature.unit : null)),
      () =>
        new CatalogValidationError(`Conflicting retained definition for Feature "${feature.id}".`),
    ),
  );
}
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
        const terms = yield* Effect.try({
          try: () => decodeCommercialTerms(row),
          catch: () =>
            new CatalogReadinessError({
              code: "INVALID_EVIDENCE",
              message: "A retained Plan version has invalid commercial terms.",
            }),
        });
        if (terms.kind === "recurring") yield* verifyPaidVersion(tx, row);
      }
      const error = validateReadyVersionSelection(rows, requestedVersionIds);
      if (error) return yield* error;
      const now = yield* DateTime.nowAsDate;
      for (const row of selected) {
        if (row.publishedAt === null) {
          yield* tx.update(tables.synza_products, row.id, { publishedAt: now });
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
          ? { limit: null, resetInterval: null }
          : {
              limit: BigInt(feature.limit),
              resetInterval: feature.reset,
            },
      ]),
    );
    const latest = Option.getOrNull(
      yield* tx.one(products.where({ planId: plan.id }).orderBy("version", "desc")),
    );
    if (latest) {
      yield* Effect.try({
        try: () => decodeCommercialTerms(latest),
        catch: (error) => {
          if (error instanceof CatalogValidationError) return error;
          throw error;
        },
      });
    }
    const comparable = latest !== null && sameCommercialTerms(latest, terms);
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
    const decision = decideVersion(
      latest,
      {
        name,
        sameCommercialTerms: comparable,
        inclusions: retainedInclusions,
      },
      stored,
    );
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
  const versions: RetainedPlanVersion[] = [];
  for (const plan of plans) {
    for (const feature of plan.includes) {
      if (featureRowIds.get(feature.id) !== null) continue;
      const row = yield* tx.insert(features, {
        featureId: feature.id,
        kind: feature.kind,
        unit: feature.kind === "metered" ? feature.unit : null,
      });
      featureRowIds.set(feature.id, row.id);
    }
  }
  for (const { plan, name, terms, desiredInclusions, decision } of prepared) {
    if (decision.type === "rename") {
      yield* tx.update(products, decision.version.id, { name });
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
    });
    for (const [featureId, inclusion] of desiredInclusions) {
      yield* tx.insert(inclusions, {
        planVersionId: row.id,
        featureId: featureRowIds.get(featureId)!,
        ...inclusion,
      });
    }
    versions.push({ id: row.id, planId: plan.id, version: row.version });
  }
  return versions as readonly RetainedPlanVersion[];
});
