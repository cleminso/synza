import { Data, DateTime, Effect, Option } from "effect";
import type { JsonValue } from "jazz-tools";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaFeature,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { decodePlans, type Inclusion, type Plan } from "./declarations.ts";
import { matchesVersion } from "./versions.ts";

type CatalogueApp = Pick<
  typeof app,
  "synza_feature" | "synza_plan_version" | "synza_plan_feature" | "synza_activity_log"
>;

class InvalidCatalogue extends Data.TaggedError("InvalidCatalogue")<{ cause: unknown }> {}
class FeatureConflict extends Data.TaggedError("FeatureConflict")<{ featureId: string }> {}
class UncertainRetention extends Data.TaggedError("UncertainRetention")<{
  planId: string;
  planVersionId: string;
  version: bigint;
  cause: JazzError;
}> {}

// @lat: [[catalog#Validate declarations]]
function conflictsWithFeature(item: Inclusion, feature: SynzaFeature) {
  return feature.kind !== item.kind || feature.unit !== (item.unit ?? null);
}

const findFeature = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogueApp,
  item: Inclusion,
) {
  const row = yield* tx.one(tables.synza_feature.where({ featureId: item.id }));
  if (Option.isSome(row) && conflictsWithFeature(item, row.value)) {
    return yield* new FeatureConflict({ featureId: item.id });
  }
  return row;
});

// @lat: [[cataloguePublication#Acceptance boundaries]]
const retainPlan = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogueApp,
  plan: Plan,
  currency: Currency,
) {
  const latest = yield* tx.one(
    tables.synza_plan_version.where({ planId: plan.id }).orderBy("version", "desc"),
  );
  if (Option.isSome(latest)) {
    const inclusions = yield* tx.all(
      tables.synza_plan_feature
        .where({ planVersionId: latest.value.id })
        .include({ feature: true }),
    );
    if (matchesVersion(plan, currency, { ...latest.value, inclusions })) {
      // A competing publisher can define a Feature after catalogue preflight.
      for (const item of plan.includes) {
        const feature = inclusions.find((row) => row.feature?.featureId === item.id)?.feature;
        if (feature && conflictsWithFeature(item, feature)) {
          return yield* new FeatureConflict({ featureId: item.id });
        }
      }
      return latest.value;
    }
  }
  const version = yield* tx.insert(tables.synza_plan_version, {
    planId: plan.id,
    version: Option.isSome(latest) ? latest.value.version + 1n : 1n,
    name: plan.name ?? null,
    groupId: plan.group ?? null,
    isDefault: plan.default ?? false,
    priceCurrency: plan.prices ? currency : null,
    prices:
      plan.prices?.map(({ interval, amountCents, intervalCount }): JsonValue =>
        interval === "once" ? { interval, amountCents } : { interval, amountCents, intervalCount },
      ) ?? null,
  });
  for (const item of plan.includes) {
    const existing = yield* findFeature(tx, tables, item);
    let featureId: string;
    if (Option.isSome(existing)) {
      featureId = existing.value.id;
    } else {
      const feature = yield* tx.insert(tables.synza_feature, {
        featureId: item.id,
        kind: item.kind,
        unit: item.unit ?? null,
      });
      featureId = feature.id;
    }
    yield* tx.insert(tables.synza_plan_feature, {
      planVersionId: version.id,
      featureId,
      limit: item.kind === "metered" ? BigInt(item.limit) : null,
      resetInterval: item.reset ?? null,
    });
  }
  // @lat: [[storage#Activity acceptance]]
  if (!plan.prices) {
    const recordedAt = yield* DateTime.nowAsDate;
    yield* tx.insert(tables.synza_activity_log, {
      planVersionId: version.id,
      kind: "catalog.plan_version_published",
      recordedAt,
      details: {},
    });
  }
  return version;
});

// @lat: [[publishCatalog#Publish offers]]
export const retainCatalogue = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogueApp,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const plans = yield* Effect.try({
    try: () => decodePlans(declarations),
    catch: (cause) => new InvalidCatalogue({ cause }),
  });
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      for (const plan of plans) {
        for (const item of plan.includes) yield* findFeature(tx, tables, item);
      }
    }),
  );
  return yield* Effect.forEach(plans, (plan) => {
    // Jazz returns the callback value only after the authority verdict. Keep
    // the attempted identity if the wait fails, without resubmitting it.
    let attempted = Option.none<SynzaPlanVersion>();
    return billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        attempted = Option.none();
        const row = yield* retainPlan(tx, tables, plan, currency);
        attempted = Option.some(row);
        return row;
      }),
    ).pipe(
      Effect.mapError((cause) =>
        cause._tag === "JazzError" &&
        cause.operation === "serializableTransaction" &&
        Option.isSome(attempted)
          ? new UncertainRetention({
              planId: plan.id,
              version: attempted.value.version,
              planVersionId: attempted.value.id,
              cause,
            })
          : cause,
      ),
      Effect.map((row) => ({
        planId: row.planId,
        planVersionId: row.id,
        version: row.version,
        status: plan.prices ? ("retained" as const) : ("ready" as const),
      })),
      Effect.result,
    );
  });
});
