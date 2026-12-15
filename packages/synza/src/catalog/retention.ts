/* Retain exact Plan versions and record their first publication. */
import { Data, DateTime, Effect, Option } from "effect";
import type { JsonValue } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { compareFeature, decodePlansEffect } from "./declarations.ts";
import type { Inclusion, Plan } from "./declarations.ts";
import { compareVersion } from "./versions.ts";

export type CatalogApp = Pick<
  typeof app,
  "synza_feature" | "synza_plan_version" | "synza_plan_feature" | "synza_activity_log"
>;

class UncertainRetention extends Data.TaggedError("UncertainRetention")<{
  planId: string;
  planVersionId: string;
  version: bigint;
  cause: AcceptanceUnknown["cause"];
}> {}

// @lat: [[publishCatalog#Publish offers]]
export const retainCatalog = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogApp,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const plans = yield* decodePlansEffect(declarations);
  return yield* retainValidatedPlans(db, tables, plans, currency);
});

// @lat: [[catalog#Validate declarations]]
export const retainValidatedPlans = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogApp,
  plans: readonly Plan[],
  currency: Currency,
) {
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      for (const plan of plans) {
        for (const item of plan.includes) yield* findFeature(tx, tables, item, plan.id);
      }
    }),
  );

  return yield* Effect.forEach(plans, (plan) =>
    retainPlanVersion(db, tables, plan, currency).pipe(Effect.result),
  );
});

export const findFeature = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogApp,
  item: Inclusion,
  planId: string,
) {
  const row = yield* tx.one(tables.synza_feature.where({ featureId: item.id }));
  if (Option.isSome(row)) {
    const comparison = compareFeature(item, row.value, planId);
    if (comparison !== "match") return yield* comparison;
  }
  return row;
});

// @lat: [[catalogPublication#Acceptance boundaries]]
const retainPlanInTransaction = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogApp,
  plan: Plan,
  currency: Currency,
) {
  const latest = yield* tx.one(
    tables.synza_plan_version.where({ planId: plan.id }).orderBy("version", "desc"),
  );
  if (Option.isSome(latest)) {
    const comparison = yield* compareVersion(tx, tables, plan, currency, latest.value);
    if (comparison === "match") return latest.value;
    // A competing publisher can define a Feature after catalog preflight.
    if (comparison !== "different") return yield* comparison;
  }

  const prices = plan.prices?.map(({ interval, amountCents, intervalCount }): JsonValue => {
    if (interval === "once") return { interval, amountCents };
    return { interval, amountCents, intervalCount };
  });

  const version = yield* tx.insert(tables.synza_plan_version, {
    planId: plan.id,
    version: Option.isSome(latest) ? latest.value.version + 1n : 1n,
    name: plan.name ?? null,
    groupId: plan.group ?? null,
    isDefault: plan.default ?? false,
    priceCurrency: plan.prices ? currency : null,
    prices: prices ?? null,
  });
  for (const item of plan.includes) {
    const existing = yield* findFeature(tx, tables, item, plan.id);
    const feature = yield* Option.match(existing, {
      onSome: Effect.succeed,
      onNone: () =>
        tx.insert(tables.synza_feature, {
          featureId: item.id,
          kind: item.kind,
          unit: item.unit ?? null,
        }),
    });
    yield* tx.insert(tables.synza_plan_feature, {
      planVersionId: version.id,
      featureId: feature.id,
      limit: item.kind === "metered" ? BigInt(item.limit) : null,
      resetInterval: item.reset ?? null,
    });
  }
  // @lat: [[storage#Activity acceptance]]
  if (!plan.prices) yield* recordPublication(tx, tables, version.id);
  return version;
});

// @lat: [[activity#Activity kinds]]
export const recordPublication = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogApp,
  planVersionId: string,
) {
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    planVersionId,
    kind: "catalog.plan_version_published",
    recordedAt,
    details: {},
  });
});

// @lat: [[storage#Jazz transaction acceptance]]
const retainPlanVersion = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogApp,
  plan: Plan,
  currency: Currency,
) {
  // Jazz returns the callback value only after the authority verdict. Keep
  // the attempted identity if the wait fails, without resubmitting it.
  let attempted = Option.none<SynzaPlanVersion>();
  const row = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attempted = Option.none();
      const version = yield* retainPlanInTransaction(tx, tables, plan, currency);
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
    planId: row.planId,
    planVersionId: row.id,
    version: row.version,
    status: plan.prices ? ("retained" as const) : ("ready" as const),
  };
});
