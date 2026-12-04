import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";

import {
  accountingError,
  checkAllowance,
  CheckInputSchema,
  invalidInput,
  mapAllowanceError,
  type CheckInput,
  type CheckResult,
} from "./accounting.ts";
import {
  evaluateAllowances,
  requireCustomer,
  type AllowanceTables,
  type Assignment,
} from "./evaluate.ts";

const decodeCheck = Schema.decodeUnknownEffect(CheckInputSchema);

// @lat: [[allowances#Check eligibility]]
// Maintenance can change periods; this check never reserves or consumes units.
export const check = Effect.fnUntraced(function* <
  SubscriptionQuery extends QueryBuilder<Assignment>,
>(db: JazzDb, tables: AllowanceTables<SubscriptionQuery>, suppliedInput: CheckInput) {
  const snapshot = yield* Effect.try({
    try: () => ({ ...suppliedInput }),
    catch: mapAllowanceError,
  });
  const input = yield* decodeCheck(snapshot).pipe(
    Effect.mapError(() => invalidInput("Invalid allowance input.")),
  );
  const required = BigInt(input.required ?? 1);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* requireCustomer(tx, tables, input.customerId);
      const features = yield* tx.all(tables.synza_features.where({ featureId: input.featureId }));
      if (features.length !== 1) {
        return yield* Effect.fail(
          features.length === 0 ? invalidInput("Unknown Feature.") : accountingError(),
        );
      }
      if (customer.removalId !== null)
        return { allowed: false, balance: null } satisfies CheckResult;
      const now = yield* DateTime.nowAsDate;
      const evaluated = yield* evaluateAllowances(tx, tables, {
        customerRowId: customer.id,
        featureRowId: features[0]!.id,
        asOf: now,
      });
      return checkAllowance(evaluated, features[0]!.kind, required);
    }),
  ).pipe(Effect.mapError(mapAllowanceError));
});
