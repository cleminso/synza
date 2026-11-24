import { DateTime, Effect, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { SynzaError } from "../error/synzaError.ts";
import type { Deduction } from "../jazz/billing.payloads.ts";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import {
  accountingError,
  invalidInput,
  mapAllowanceError,
  ReportInputSchema,
} from "./allowance.ts";
import type { ReportInput, ReportResult } from "./allowance.ts";
import type { AllowanceTables, Assignment, Receipt } from "./allowance.storage.ts";
import { evaluateAllowances, requireCustomer } from "./evaluation.ts";
import { nextSequence, nonnegativeCounter } from "../jazz/quantity.ts";
import { DeductionsReadSchema } from "./allowance.read.ts";

const decodeInput = Schema.decodeUnknownEffect(ReportInputSchema);
const isValidDate = Schema.is(Schema.Date);

const receiptResult = Effect.fnUntraced(function* (receipt: Receipt) {
  const deductions = yield* Schema.decodeUnknownEffect(DeductionsReadSchema)(
    receipt.deductions,
  ).pipe(Effect.mapError(accountingError));
  return yield* Effect.try({
    try: () => {
      const sum = deductions.reduce((total, deduction) => total + BigInt(deduction.quantity), 0n);
      nonnegativeCounter(receipt.decisionSequence);
      if (
        receipt.amount <= 0n ||
        receipt.amount > BigInt(Number.MAX_SAFE_INTEGER) ||
        receipt.consumed !== (receipt.success ? receipt.amount : 0n) ||
        sum !== receipt.consumed ||
        (!receipt.success && deductions.length !== 0) ||
        !isValidDate(receipt.decidedAt)
      )
        throw accountingError();
      return { success: receipt.success, consumed: receipt.consumed } satisfies ReportResult;
    },
    catch: mapAllowanceError,
  });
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
  const input = yield* decodeInput(snapshot).pipe(
    Effect.mapError(() => invalidInput("Invalid allowance input.")),
  );
  const amount = BigInt(input.amount ?? 1);
  let attempted: { customerRowId: string; featureRowId: string } | undefined;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* requireCustomer(tx, tables, input.customerId);
      const receipts = yield* tx.all(
        tables.synza_report_receipts.where({
          customerId: customer.id,
          attemptId: input.attemptId,
        }),
      );
      if (receipts.length > 1) return yield* Effect.fail(accountingError());
      const receipt = receipts[0];
      if (!receipt && customer.removalId !== null) {
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Customer removal is in progress.",
          }),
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
            new SynzaError({
              code: "CONFLICT",
              message: "Report identity has different intent.",
            }),
          );
        }
        return yield* receiptResult(receipt);
      }
      if (features.length > 1) return yield* Effect.fail(accountingError());
      const feature = features[0];
      if (!feature || feature.kind !== "metered") {
        return yield* Effect.fail(invalidInput("Reports require a known metered Feature."));
      }
      const now = yield* DateTime.nowAsDate;
      const sequence = yield* Effect.try({
        try: () => nextSequence(customer.billingSequence),
        catch: mapAllowanceError,
      });
      const { allocations } = yield* evaluateAllowances(tx, tables, {
        customerRowId: customer.id,
        featureRowId: feature.id,
        asOf: now,
        sequence,
      });
      const available = allocations.reduce((sum, allocation) => sum + allocation.remaining, 0n);
      const success = available >= amount;
      let needed = success ? amount : 0n;
      const deductions: Deduction[] = [];
      for (const allocation of allocations) {
        if (needed === 0n) break;
        const quantity = allocation.remaining < needed ? allocation.remaining : needed;
        if (quantity === 0n) continue;
        const entitlement = allocation.entitlement;
        const consumed = entitlement.baseConsumed + quantity;
        yield* tx.update(tables.synza_entitlements, entitlement.id, {
          baseConsumed: consumed,
          updatedAt: now,
        });
        deductions.push({
          entitlementId: entitlement.id,
          periodId: entitlement.periodId,
          allocationId: allocation.allocationId,
          quantity: quantity.toString(),
        });
        needed -= quantity;
      }
      const consumed = success ? amount : 0n;
      yield* tx.insert(tables.synza_report_receipts, {
        customerId: customer.id,
        attemptId: input.attemptId,
        featureId: feature.id,
        amount,
        decidedAt: now,
        decisionSequence: sequence,
        success,
        consumed,
        deductions,
        recordedAt: now,
        updatedAt: now,
      });
      yield* tx.update(tables.synza_customers, customer.id, {
        billingSequence: sequence,
        updatedAt: now,
      });
      attempted = { customerRowId: customer.id, featureRowId: feature.id };
      return { success, consumed } satisfies ReportResult;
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
          return yield* receiptResult(receipt);
        }),
    ),
  );
});
