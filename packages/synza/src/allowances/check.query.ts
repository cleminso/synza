import { DateTime, Effect, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import { accountingError, CheckInputSchema, invalidInput, mapAllowanceError } from "./allowance.ts";
import type { CheckInput, CheckResult } from "./allowance.ts";
import type { AllowanceTables, Assignment } from "./allowance.storage.ts";
import { evaluateAllowances, requireCustomer } from "./evaluation.ts";
import { nextSequence, nonnegativeCounter } from "../jazz/quantity.ts";

const decodeInput = Schema.decodeUnknownEffect(CheckInputSchema);

// @lat: [[allowances#Check eligibility]]
// Maintenance can change periods; this check never reserves or consumes units.
export const check = Effect.fnUntraced(function* <
  SubscriptionQuery extends QueryBuilder<Assignment>,
>(db: JazzDb, tables: AllowanceTables<SubscriptionQuery>, suppliedInput: CheckInput) {
  const snapshot = yield* Effect.try({
    try: () => ({ ...suppliedInput }),
    catch: mapAllowanceError,
  });
  const input = yield* decodeInput(snapshot).pipe(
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
      const sequence = yield* Effect.try({
        try: () => nonnegativeCounter(customer.billingSequence) + 1n,
        catch: mapAllowanceError,
      });
      const evaluated = yield* evaluateAllowances(tx, tables, {
        customerRowId: customer.id,
        featureRowId: features[0]!.id,
        asOf: now,
        sequence,
      });
      if (evaluated.changed) {
        yield* Effect.try({
          try: () => nextSequence(customer.billingSequence),
          catch: mapAllowanceError,
        });
        yield* tx.update(tables.synza_customers, customer.id, {
          billingSequence: sequence,
          updatedAt: now,
        });
      }
      if (features[0]!.kind === "boolean") {
        return { allowed: evaluated.booleanAccess, balance: null } satisfies CheckResult;
      }
      if (evaluated.allocations.length === 0) {
        return { allowed: false, balance: null } satisfies CheckResult;
      }
      const remaining = evaluated.allocations.reduce(
        (sum, allocation) => sum + allocation.remaining,
        0n,
      );
      return { allowed: remaining >= required, balance: { remaining } } satisfies CheckResult;
    }),
  ).pipe(Effect.mapError(mapAllowanceError));
});
