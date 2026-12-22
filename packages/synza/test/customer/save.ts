import { DateTime, Effect, Option } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { prepareCatalog } from "#catalog/versions.ts";
import { acceptCustomer, decodeUpsert } from "#customer/operations.ts";
import { firstResetAt } from "#entitlement/period.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import type { Observations } from "#subscription/read.ts";

const observations: Observations = () => Effect.succeed(new Map());
export const localSubscriptions = { observations };

export const customerReadContext = (db: JazzDb, tables: typeof app) => ({
  db,
  tables,
  provider: { subscription: localSubscriptions },
});

export const saveCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: typeof app,
  input: unknown,
  catalog = prepareCatalog([], "usd"),
) {
  const { upsertProviderCustomer, ...profile } = yield* decodeUpsert(input);
  if (upsertProviderCustomer) return yield* Effect.die("Use upsertCustomer for provider sync");
  return yield* acceptCustomer({ ...customerReadContext(db, tables), catalog }, profile, "upsert");
});

export const seedAllocation = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: typeof app,
  customerId: string,
  planId: string,
) {
  const activatedAt = yield* DateTime.nowAsDate;
  return yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      const version = Option.getOrThrow(yield* tx.one(tables.synza_plan_version.where({ planId })));
      const planVersionId = version.id;
      const assignment = yield* tx.insert(tables.synza_subscription, {
        customerId,
        planVersionId,
        activatedAt,
        phase: "accepted",
        eligibility: "eligible",
      });
      const features = yield* tx.all(tables.synza_plan_feature.where({ planVersionId }));
      for (const { featureId, limit, resetInterval } of features) {
        yield* tx.insert(tables.synza_entitlement, {
          customerId,
          subscriptionId: assignment.id,
          featureId,
          limit,
          balance: limit,
          nextResetAt: resetInterval
            ? yield* Effect.fromResult(firstResetAt(activatedAt, resetInterval))
            : null,
        });
      }
      return assignment;
    }),
  );
});
