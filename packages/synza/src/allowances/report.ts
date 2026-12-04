import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";
import { JazzError } from "jazz-tools/effect";

import { SynzaError } from "#errors/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import {
  accountingError,
  invalidInput,
  mapAllowanceError,
  prepareConsumption,
  ReportInputSchema,
} from "./accounting.ts";
import type { ReportInput, ReportResult } from "./accounting.ts";
import { evaluateAllowances, requireCustomer } from "./evaluate.ts";
import type { AllowanceTables, Assignment, Receipt } from "./evaluate.ts";

const decodeReport = Schema.decodeUnknownEffect(ReportInputSchema);

export function readReceiptResult(receipt: Receipt): ReportResult {
  if (receipt.amount <= 0n || receipt.amount > BigInt(Number.MAX_SAFE_INTEGER))
    throw accountingError();
  return { success: receipt.success, consumed: receipt.success ? receipt.amount : 0n };
}

// @lat: [[storage#Report acceptance]]
// Receipt, renewal, and deductions share authority acceptance. Host work is outside it.
export const report = Effect.fnUntraced(function* <
  SubscriptionQuery extends QueryBuilder<Assignment>,
>(db: JazzDb, tables: AllowanceTables<SubscriptionQuery>, suppliedInput: ReportInput) {
  const snapshot = yield* Effect.try({
    try: () => ({ ...suppliedInput }),
    catch: mapAllowanceError,
  });
  const input = yield* decodeReport(snapshot).pipe(
    Effect.mapError(() => invalidInput("Invalid allowance input.")),
  );
  const amount = BigInt(input.amount ?? 1);
  let attempted: { customerRowId: string; featureRowId: string } | undefined;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* requireCustomer(tx, tables, input.customerId);
      const receipts = yield* tx.all(
        tables.synza_report_receipts.where({ customerId: customer.id, attemptId: input.attemptId }),
      );
      if (receipts.length > 1) return yield* Effect.fail(accountingError());
      const receipt = receipts[0];
      if (!receipt && customer.removalId !== null) {
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
        );
      }
      const features = yield* tx.all(tables.synza_features.where({ featureId: input.featureId }));
      // @lat: [[allowances#Report identity and replay]]
      // Accepted history survives loss of access and pending Customer removal.
      if (receipt) {
        if (
          features.length !== 1 ||
          features[0]!.id !== receipt.featureId ||
          receipt.amount !== amount
        ) {
          return yield* Effect.fail(
            new SynzaError({ code: "CONFLICT", message: "Report identity has different intent." }),
          );
        }
        return yield* Effect.try({
          try: () => readReceiptResult(receipt),
          catch: mapAllowanceError,
        });
      }
      if (features.length > 1) return yield* Effect.fail(accountingError());
      const feature = features[0];
      if (!feature || feature.kind !== "metered") {
        return yield* Effect.fail(invalidInput("Reports require a known metered Feature."));
      }
      // @lat: [[allowances#Report decision time]]
      // Confirmed rejection leaves no accepted instant; replay above keeps an accepted one.
      const now = yield* DateTime.nowAsDate;
      const { allocations } = yield* evaluateAllowances(tx, tables, {
        customerRowId: customer.id,
        featureRowId: feature.id,
        asOf: now,
      });
      const prepared = yield* Effect.try({
        try: () => prepareConsumption(allocations, amount),
        catch: mapAllowanceError,
      });
      for (const update of prepared.updates) {
        yield* tx.update(tables.synza_entitlements, update.entitlementId, {
          baseConsumed: update.baseConsumed,
        });
      }
      yield* tx.insert(tables.synza_report_receipts, {
        customerId: customer.id,
        attemptId: input.attemptId,
        featureId: feature.id,
        amount,
        success: prepared.result.success,
      });
      attempted = { customerRowId: customer.id, featureRowId: feature.id };
      return prepared.result;
    }),
  ).pipe(
    Effect.catchIf(
      (error): error is JazzError =>
        error instanceof JazzError && error.operation === "serializableTransaction",
      (error) =>
        Effect.gen(function* () {
          const expected = attempted;
          if (!expected) return yield* Effect.fail(error);
          // Authority reads may prove acceptance; a missing receipt does not prove rollback.
          const receipts = yield* db
            .all(
              tables.synza_report_receipts.where({
                customerId: expected.customerRowId,
                attemptId: input.attemptId,
              }),
              { tier: "remote" },
            )
            .pipe(Effect.mapError(() => error));
          const receipt = receipts[0];
          if (
            receipts.length !== 1 ||
            !receipt ||
            receipt.featureId !== expected.featureRowId ||
            receipt.amount !== amount
          )
            return yield* Effect.fail(error);
          return yield* Effect.try({
            try: () => readReceiptResult(receipt),
            catch: mapAllowanceError,
          });
        }),
    ),
    Effect.mapError(mapAllowanceError),
  );
});
