import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";

import { SynzaError } from "#error/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import { nextSequence, nonnegativeCounter } from "#jazz/quantity.ts";

import {
  accountingError,
  checkAllowance,
  CheckInputSchema,
  invalidInput,
  mapAllowanceError,
  prepareConsumption,
  ReportInputSchema,
} from "./entitlement.model.ts";
import type { CheckInput, CheckResult, ReportInput } from "./entitlement.model.ts";
import { readReceiptResult } from "./entitlement.read.ts";
import { evaluateAllowances, requireCustomer } from "./entitlement.storage.ts";
import type { AllowanceTables, Assignment } from "./entitlement.tables.ts";

const decodeCheck = Schema.decodeUnknownEffect(CheckInputSchema);
const decodeReport = Schema.decodeUnknownEffect(ReportInputSchema);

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
      const sequence = yield* Effect.try({
        try: () => nonnegativeCounter(customer.billingSequence) + 1n,
        catch: mapAllowanceError,
      });
      const evaluated = yield* evaluateAllowances(tx, tables, {
        customerRowId: customer.id,
        featureRowId: features[0]!.id,
        asOf: now,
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
      return checkAllowance(evaluated, features[0]!.kind, required);
    }),
  ).pipe(Effect.mapError(mapAllowanceError));
});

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
      const sequence = yield* Effect.try({
        try: () => nextSequence(customer.billingSequence),
        catch: mapAllowanceError,
      });
      const { allocations, unsafeSourceEntitlementIds } = yield* evaluateAllowances(tx, tables, {
        customerRowId: customer.id,
        featureRowId: feature.id,
        asOf: now,
      });
      const prepared = yield* Effect.try({
        try: () => prepareConsumption(allocations, amount, unsafeSourceEntitlementIds),
        catch: mapAllowanceError,
      });
      for (const update of prepared.updates) {
        yield* tx.update(tables.synza_entitlements, update.entitlementId, {
          baseConsumed: update.baseConsumed,
          updatedAt: now,
        });
      }
      yield* tx.insert(tables.synza_report_receipts, {
        customerId: customer.id,
        attemptId: input.attemptId,
        featureId: feature.id,
        amount,
        decidedAt: now,
        decisionSequence: sequence,
        ...prepared.result,
        recordedAt: now,
        updatedAt: now,
      });
      yield* tx.update(tables.synza_customers, customer.id, {
        billingSequence: sequence,
        updatedAt: now,
      });
      attempted = { customerRowId: customer.id, featureRowId: feature.id };
      return prepared.result;
    }),
  ).pipe(
    Effect.mapError(mapAllowanceError),
    Effect.catchIf(
      (error) => error.code === "OUTCOME_UNKNOWN",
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
  );
});
