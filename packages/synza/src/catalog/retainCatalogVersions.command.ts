import { DateTime, Effect, Option } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import {
  CatalogValidationError,
  type BillingInterval,
  type PlanDeclaration,
  type ReplacementPolicy,
  type ResetInterval,
  validateCatalog,
} from "./catalog.declarations.ts";

type Currency = "usd" | "eur";
type TaxTreatment = "inclusive" | "exclusive";
type Recorded = { recordedAt: Date; updatedAt: Date };
type FeatureFields = { featureId: string; kind: "boolean" | "metered"; unit: string | null };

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
type InclusionFields = {
  planVersionId: string;
  featureId: string;
  limit: bigint | null;
  resetInterval: ResetInterval | null;
  replacementPolicy: ReplacementPolicy | null;
};
type CommercialTerms = Pick<
  PlanFields,
  "groupId" | "isDefault" | "amountMinor" | "currency" | "billingInterval" | "taxTreatment"
>;
type InclusionTerms = Omit<InclusionFields, "planVersionId" | "featureId">;

type CatalogTable<
  Fields,
  Optional extends keyof Fields,
  Filter,
  Query = QueryBuilder<Fields & { id: string }>,
> = TableProxy<
  Fields & { id: string },
  Omit<Fields, Optional> & Partial<Pick<Fields, Optional>> & Recorded
> & { where(filter: Filter): Query };

// Accept only the generated handles used here, without coupling to the host's other tables.
export type CatalogTables = {
  synza_features: CatalogTable<FeatureFields, "unit", { featureId: string }>;
  synza_products: QueryBuilder<PlanFields & { id: string }> &
    CatalogTable<
      PlanFields,
      Exclude<keyof PlanFields, "planId" | "version">,
      { planId: string } | { id: string },
      {
        orderBy(column: "version", direction: "desc"): QueryBuilder<PlanFields & { id: string }>;
      }
    >;
  synza_product_features: CatalogTable<
    InclusionFields,
    "limit" | "resetInterval" | "replacementPolicy",
    { planVersionId: string }
  >;
};

export type RetainedPlanVersion = {
  readonly id: string;
  readonly planId: string;
  readonly version: bigint;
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

/** Retain exact local versions. This operation does not publish them or mark them purchase-ready. */
export const retainCatalogVersions = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogTables,
  options: {
    readonly plans: readonly PlanDeclaration[];
    readonly currency?: Currency | undefined;
    readonly taxTreatment?: TaxTreatment | undefined;
  },
) {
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

  return yield* billingTransaction(db, (tx) =>
    retainVersions(tx, tables, plans, currency, taxTreatment),
  );
});

const retainVersions = Effect.fnUntraced(function* (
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
  const now = yield* DateTime.nowAsDate;
  const timestamps = { recordedAt: now, updatedAt: now };
  const featureRowIds = new Map<string, string>();
  const versions: RetainedPlanVersion[] = [];

  for (const plan of plans) {
    for (const feature of plan.includes) {
      if (featureRowIds.has(feature.id)) continue;
      const unit = feature.kind === "metered" ? feature.unit : null;
      const existing = yield* readRetainedFeature(tx, features, feature);
      if (Option.isSome(existing)) {
        featureRowIds.set(feature.id, existing.value.id);
      } else {
        const row = yield* tx.insert(features, {
          featureId: feature.id,
          kind: feature.kind,
          unit,
          ...timestamps,
        });
        featureRowIds.set(feature.id, row.id);
      }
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
    const desiredInclusions = new Map(
      plan.includes.map((feature) => [
        featureRowIds.get(feature.id)!,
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
    const stored = comparable
      ? yield* tx.all(inclusions.where({ planVersionId: latest.id }))
      : null;
    const decision = decideVersion(latest, { name, terms, inclusions: desiredInclusions }, stored);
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
        featureId,
        ...inclusion,
        ...timestamps,
      });
    }
    versions.push({ id: row.id, planId: plan.id, version: row.version });
  }
  return versions as readonly RetainedPlanVersion[];
});

function readRetainedFeature(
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

// @lat: [[catalog#Version publication]]
// Exact commercial terms stay fixed for existing assignments. Display names may change.
function decideVersion(
  latest: (PlanFields & { id: string }) | null,
  desired: {
    readonly name: string | null;
    readonly terms: CommercialTerms;
    readonly inclusions: ReadonlyMap<string, InclusionTerms>;
  },
  stored: readonly InclusionFields[] | null,
) {
  if (
    !latest ||
    !sameCommercialTerms(latest, desired.terms) ||
    !stored ||
    !sameInclusions(stored, desired.inclusions)
  ) {
    return { type: "createVersion", version: (latest?.version ?? 0n) + 1n } as const;
  }
  const version = { id: latest.id, planId: latest.planId, version: latest.version };
  return { type: latest.name === desired.name ? "keep" : "rename", version } as const;
}

function sameCommercialTerms(left: CommercialTerms, right: CommercialTerms) {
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
  for (const { featureId, limit, resetInterval, replacementPolicy } of stored) {
    if (seen.has(featureId)) return false;
    const inclusion = desired.get(featureId);
    if (!inclusion) return false;
    // @lat: [[catalog#Plan feature terms]]
    // An omitted stored metered policy still means Fresh; it must not create a new version.
    const policy = limit === null ? replacementPolicy : (replacementPolicy ?? "fresh");
    if (
      limit !== inclusion.limit ||
      resetInterval !== inclusion.resetInterval ||
      policy !== inclusion.replacementPolicy
    )
      return false;
    seen.add(featureId);
  }
  return true;
}
