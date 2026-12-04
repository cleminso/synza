import { Effect } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import { expect, it } from "vitest";

import { check } from "../../src/allowances/check.ts";
import { reconcileAssignmentAllowances } from "../../src/allowances/evaluate.ts";
import { report } from "../../src/allowances/report.ts";
import { billingTransaction } from "../../src/jazz/billingTransaction.ts";
import { billingStorage } from "../support/billing.ts";

// @lat: [[allowances#Report identity and replay]], [[storage#Report acceptance]]
it("accepts whole reports, retains refusals, and replays after removal without deductions", async () => {
  const { jazz, db, tables } = await billingStorage();
  try {
    const { customer, allocation } = await Effect.runPromise(
      billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const customer = yield* tx.insert(tables.synza_customers, { customerId: "customer" });
          const feature = yield* tx.insert(tables.synza_features, {
            featureId: "credits",
            kind: "metered",
            unit: "credit",
          });
          const version = yield* tx.insert(tables.synza_products, { planId: "free", version: 1n });
          yield* tx.insert(tables.synza_product_features, {
            planVersionId: version.id,
            featureId: feature.id,
            limit: 10n,
            resetInterval: "month",
          });
          const assignment = yield* tx.insert(tables.synza_subscriptions, {
            customerId: customer.id,
            planVersionId: version.id,
            effectiveAt: new Date(),
          });
          yield* reconcileAssignmentAllowances(tx, tables, {
            assignmentId: assignment.id,
            asOf: new Date(),
          });
          const [allocation] = yield* tx.all(
            tables.synza_entitlements.where({ subscriptionId: assignment.id }),
          );
          return { customer, allocation: allocation! };
        }),
      ),
    );
    const input = {
      customerId: "customer",
      featureId: "credits",
      attemptId: "accepted",
      amount: 7,
    };
    const concurrent = await Promise.all([
      Effect.runPromise(report(db, tables, input)),
      Effect.runPromise(report(db, tables, input)),
    ]);
    expect(concurrent).toEqual([
      { success: true, consumed: 7n },
      { success: true, consumed: 7n },
    ]);
    expect(
      await Effect.runPromise(report(db, tables, { ...input, attemptId: "refused", amount: 4 })),
    ).toEqual({ success: false, consumed: 0n });
    // Lose only the caller's acceptance response, after real authority acceptance.
    const lostResponse: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              new JazzError({
                operation: "serializableTransaction",
                cause: new Error("Injected response loss"),
              }),
            ),
          ),
        ),
    };
    expect(
      await Effect.runPromise(
        report(lostResponse, tables, {
          ...input,
          attemptId: "reconciled",
          amount: 1,
        }),
      ),
    ).toEqual({ success: true, consumed: 1n });
    let uncertainAttempts = 0;
    const missingReceipt: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        Effect.suspend(() => {
          uncertainAttempts += 1;
          return db.serializableTransaction((tx) =>
            body(tx).pipe(
              Effect.flatMap(() =>
                Effect.fail(
                  new JazzError({
                    operation: "serializableTransaction",
                    cause: new Error("Injected missing acceptance evidence"),
                  }),
                ),
              ),
            ),
          );
        }),
    };
    const unknown = await Effect.runPromise(
      Effect.flip(report(missingReceipt, tables, { ...input, attemptId: "unknown", amount: 1 })),
    );
    expect(unknown.code).toBe("OUTCOME_UNKNOWN");
    expect(uncertainAttempts).toBe(1);
    expect(
      await Effect.runPromise(check(db, tables, { customerId: "customer", featureId: "credits" })),
    ).toEqual({ allowed: true, balance: { remaining: 2n } });
    await Effect.runPromise(
      billingTransaction(db, (tx) =>
        tx.update(tables.synza_customers, customer.id, { removalId: crypto.randomUUID() }),
      ),
    );
    expect(await Effect.runPromise(report(db, tables, input))).toEqual({
      success: true,
      consumed: 7n,
    });
    expect(
      await Effect.runPromise(report(db, tables, { ...input, attemptId: "refused", amount: 4 })),
    ).toEqual({ success: false, consumed: 0n });
    const rows = await Effect.runPromise(
      db.all(tables.synza_entitlements.where({ id: allocation.id })),
    );
    expect(rows[0]!.baseConsumed).toBe(8n);
    expect(await Effect.runPromise(db.all(tables.synza_report_receipts))).toHaveLength(3);
    const conflict = await Effect.runPromise(
      Effect.flip(report(db, tables, { ...input, amount: 1 })),
    );
    expect(conflict.code).toBe("CONFLICT");
  } finally {
    await jazz.close();
  }
});
