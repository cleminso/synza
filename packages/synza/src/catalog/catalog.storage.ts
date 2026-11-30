import { Effect, Option } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import {
  CatalogValidationError,
  type InclusionFields,
  type PlanDeclaration,
  type PlanFields,
} from "./catalog.model.ts";

type FeatureFields = { featureId: string; kind: "boolean" | "metered"; unit: string | null };
type CatalogTable<
  Fields,
  Optional extends keyof Fields,
  Filter,
  Query = QueryBuilder<Fields & { id: string }>,
> = TableProxy<
  Fields & { id: string },
  Omit<Fields, Optional> &
    Partial<Pick<Fields, Optional>> & {
      recordedAt: Date;
      updatedAt: Date;
    }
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
    "limit" | "resetInterval" | "replacementPolicy",
    { planVersionId: string }
  >;
};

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
