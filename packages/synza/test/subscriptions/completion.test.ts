import { Effect, Exit } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { describe, expect, it } from "vitest";

import { reconcileAssignmentAllowances } from "../../src/allowances/evaluate.ts";
import { billingTransaction } from "../../src/jazz/billingTransaction.ts";
import {
  completePurchase,
  CompletionEvidenceInvalid,
  completeAssignmentLifecycle,
  CompletionConflict,
} from "../../src/subscriptions/complete.ts";
import type { PurchaseCoreTables, PurchaseStore } from "../../src/subscriptions/integration.ts";
import { purchaseStore } from "../../src/subscriptions/purchases.ts";
import { billingStorage } from "../support/billing.ts";

// This double protects rejection before storage, not Jazz persistence or acceptance.
const forbiddenStorage = () => Effect.die("Invalid evidence reached storage.");
const transaction: JazzTransaction = {
  transaction: {} as JazzTransaction["transaction"],
  all: forbiddenStorage,
  one: forbiddenStorage,
  insert: forbiddenStorage,
  upsert: forbiddenStorage,
  update: forbiddenStorage,
  delete: forbiddenStorage,
  restore: forbiddenStorage,
};
const occupancy: PurchaseStore<never> = {
  find: forbiddenStorage,
  list: forbiddenStorage,
  readSource: forbiddenStorage,
};

describe("purchase completion", () => {
  // @lat: [[application#Explicit knowledge]]
  it("rejects future verification without reading or changing stored work", async () => {
    const result = await Effect.runPromiseExit(
      completePurchase(transaction, {} as PurchaseCoreTables, "original-purchase", {
        now: new Date("2026-01-01T00:00:00Z"),
        occupancy,
        evidence: {
          kind: "closed",
          customerRowId: "original-customer",
          planVersionId: "original-version",
          sourceAssignmentId: null,
          verifiedAt: new Date("2026-01-02T00:00:00Z"),
          reason: "VERIFIED_CLOSURE",
        },
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) {
      const failure = await Effect.runPromise(Effect.flip(Effect.failCause(result.cause)));
      expect(failure).toBeInstanceOf(CompletionEvidenceInvalid);
    }
  });

  // @lat: [[application#Acceptance composition]], [[purchases#Reentry and replay]]
  it("stages activation and outcome together, rolls both back, and replays without another allocation", async () => {
    const { jazz, db, tables } = await billingStorage();
    try {
      const now = new Date();
      const original = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(tables.synza_customers, { customerId: "paid" });
            const feature = yield* tx.insert(tables.synza_features, {
              featureId: "credits",
              kind: "metered",
              unit: "credit",
            });
            const target = yield* tx.insert(tables.synza_products, {
              planId: "paid",
              version: 1n,
              amountMinor: 1000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: now,
            });
            yield* tx.insert(tables.synza_product_features, {
              planVersionId: target.id,
              featureId: feature.id,
              limit: 10n,
              resetInterval: "month",
            });
            const purchase = yield* tx.insert(tables.synza_purchases, {
              customerId: customer.id,
              planVersionId: target.id,
              requestKey: "original",
              outcome: "unresolved",
              admittedAt: now,
            });
            return { customer, target, purchase };
          }),
        ),
      );
      const store = purchaseStore(tables, {
        hasUnresolvedRequests: () => Effect.succeed(false),
        readSource: () => Effect.succeed({ hasBinding: false, futureIntent: "none" as const }),
      });
      const options = {
        now,
        occupancy: store,
        evidence: {
          kind: "paidService" as const,
          customerRowId: original.customer.id,
          planVersionId: original.target.id,
          sourceAssignmentId: null,
          verifiedAt: now,
          coverage: {
            startsAt: now,
            endsAt: new Date(now.getTime() + 60_000),
            verifiedAt: now,
          },
        },
      };
      const failed = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          completePurchase(tx, tables, original.purchase.id, options).pipe(
            Effect.andThen(Effect.fail("adapter-evidence-write-failed")),
          ),
        ).pipe(Effect.flip),
      );
      expect(failed).toBe("adapter-evidence-write-failed");
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toEqual([]);
      expect(await Effect.runPromise(db.all(tables.synza_entitlements))).toEqual([]);
      expect((await Effect.runPromise(db.all(tables.synza_purchases)))[0]!.outcome).toBe(
        "unresolved",
      );

      const accepted = await Effect.runPromise(
        billingTransaction(db, (tx) => completePurchase(tx, tables, original.purchase.id, options)),
      );
      expect(accepted).toMatchObject({ outcome: "accepted", changed: true });
      const allocations = await Effect.runPromise(db.all(tables.synza_entitlements));
      expect(allocations).toHaveLength(1);
      expect(allocations[0]!.baseConsumed).toBe(0n);
      const [assignment] = await Effect.runPromise(db.all(tables.synza_subscriptions));
      expect(assignment).toMatchObject({
        id: accepted.assignmentId,
        customerId: original.customer.id,
        planVersionId: original.target.id,
        sourceAssignmentId: null,
      });
      expect(allocations[0]).toMatchObject({
        customerId: original.customer.id,
        subscriptionId: accepted.assignmentId,
      });
      const [inclusion] = await Effect.runPromise(db.all(tables.synza_product_features));
      expect(allocations[0]).toMatchObject({
        productFeatureId: inclusion!.id,
        featureId: inclusion!.featureId,
      });
      expect((await Effect.runPromise(db.all(tables.synza_purchases)))[0]).toMatchObject({
        id: original.purchase.id,
        customerId: original.customer.id,
        planVersionId: original.target.id,
        outcome: "accepted",
        resultAssignmentId: accepted.assignmentId,
      });
      await Effect.runPromise(
        billingTransaction(db, (tx) =>
          tx.update(tables.synza_customers, original.customer.id, {
            removalId: crypto.randomUUID(),
          }),
        ),
      );
      const replay = await Effect.runPromise(
        billingTransaction(db, (tx) => completePurchase(tx, tables, original.purchase.id, options)),
      );
      expect(replay).toEqual({ ...accepted, changed: false });
      expect(await Effect.runPromise(db.all(tables.synza_entitlements))).toEqual(allocations);
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toHaveLength(1);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[subscriptions#Scheduled activation]]
  it("scheduling grants no access and first delayed activation retains its accepted instant", async () => {
    const { jazz, db, tables } = await billingStorage();
    try {
      const now = new Date();
      const boundary = new Date(now.getTime() + 60_000);
      const state = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(tables.synza_customers, { customerId: "scheduled" });
            const sourceVersion = yield* tx.insert(tables.synza_products, {
              planId: "paid",
              version: 1n,
              groupId: "tier",
              amountMinor: 1000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: now,
            });
            const target = yield* tx.insert(tables.synza_products, {
              planId: "free",
              version: 1n,
              groupId: "tier",
              publishedAt: now,
            });
            const source = yield* tx.insert(tables.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: sourceVersion.id,
              effectiveAt: new Date(now.getTime() - 1000),
              coverageEndsAt: boundary,
            });
            const purchase = yield* tx.insert(tables.synza_purchases, {
              customerId: customer.id,
              planVersionId: target.id,
              sourceAssignmentId: source.id,
              requestKey: "scheduled",
              outcome: "unresolved",
              admittedAt: now,
            });
            return { customer, source, target, purchase };
          }),
        ),
      );
      const store = purchaseStore(tables, {
        hasUnresolvedRequests: () => Effect.succeed(false),
        readSource: () => Effect.succeed({ hasBinding: true, futureIntent: "none" as const }),
      });
      const identity = {
        customerRowId: state.customer.id,
        planVersionId: state.target.id,
        sourceAssignmentId: state.source.id,
        verifiedAt: now,
      };
      const scheduled = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          completePurchase(tx, tables, state.purchase.id, {
            now,
            occupancy: store,
            evidence: {
              ...identity,
              kind: "futureTerms",
              scheduledFor: boundary,
              replacedPurchases: [],
            },
          }),
        ),
      );
      const targets = await Effect.runPromise(
        db.all(tables.synza_subscriptions.where({ id: scheduled.assignmentId! })),
      );
      expect(targets[0]!.effectiveAt).toBeNull();
      expect(await Effect.runPromise(db.all(tables.synza_entitlements))).toEqual([]);
      const acceptedAt = new Date(boundary.getTime() + 60_000);
      const activate = (at: Date) =>
        billingTransaction(db, (tx) =>
          completePurchase(tx, tables, state.purchase.id, {
            now: at,
            occupancy: store,
            evidence: {
              ...identity,
              kind: "scheduledService",
              assignmentId: scheduled.assignmentId!,
              coverage: null,
              sourceCancellation: {
                assignmentId: state.source.id,
                endsAt: boundary,
                verifiedAt: now,
              },
            },
          }),
        );
      await Effect.runPromise(activate(acceptedAt));
      expect(
        (
          await Effect.runPromise(
            db.all(tables.synza_subscriptions.where({ id: scheduled.assignmentId! })),
          )
        )[0]!.effectiveAt,
      ).toEqual(acceptedAt);
      const replay = await Effect.runPromise(activate(new Date(acceptedAt.getTime() + 60_000)));
      expect(replay.changed).toBe(false);
      expect(
        (
          await Effect.runPromise(
            db.all(tables.synza_subscriptions.where({ id: scheduled.assignmentId! })),
          )
        )[0]!.effectiveAt,
      ).toEqual(acceptedAt);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[subscriptions#Prospective coverage restoration]], [[allowances#Safety requirements]]
  it("restores only current service and preserves consumed units, allocation identity, and report history", async () => {
    const { jazz, db, tables } = await billingStorage();
    try {
      const now = new Date();
      const start = new Date(now.getTime() - 120_000);
      const state = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(tables.synza_customers, {
              customerId: "restoration",
            });
            const feature = yield* tx.insert(tables.synza_features, {
              featureId: "credits",
              kind: "metered",
              unit: "credit",
            });
            const version = yield* tx.insert(tables.synza_products, {
              planId: "paid",
              version: 1n,
              amountMinor: 1000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: start,
            });
            yield* tx.insert(tables.synza_product_features, {
              planVersionId: version.id,
              featureId: feature.id,
              limit: 10n,
              resetInterval: "month",
            });
            const assignment = yield* tx.insert(tables.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: version.id,
              effectiveAt: start,
              coverageEndsAt: new Date(now.getTime() - 60_000),
            });
            yield* reconcileAssignmentAllowances(tx, tables, {
              assignmentId: assignment.id,
              asOf: start,
            });
            const [allocation] = yield* tx.all(
              tables.synza_entitlements.where({ subscriptionId: assignment.id }),
            );
            // Retained history fixture: an earlier accepted report consumed seven units.
            yield* tx.update(tables.synza_entitlements, allocation!.id, { baseConsumed: 7n });
            const receipt = yield* tx.insert(tables.synza_report_receipts, {
              customerId: customer.id,
              featureId: feature.id,
              attemptId: "original-report",
              amount: 7n,
              success: true,
            });
            return {
              customer,
              version,
              assignment,
              receipt,
              allocation: { ...allocation!, baseConsumed: 7n },
            };
          }),
        ),
      );
      const store = purchaseStore(tables, {
        hasUnresolvedRequests: () => Effect.succeed(false),
        readSource: () => Effect.succeed({ hasBinding: true, futureIntent: "none" as const }),
      });
      const restored = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          completeAssignmentLifecycle(tx, tables, state.assignment.id, {
            now,
            occupancy: store,
            evidence: {
              kind: "service",
              customerRowId: state.customer.id,
              planVersionId: state.version.id,
              verifiedAt: now,
              coverage: {
                startsAt: new Date(now.getTime() - 30_000),
                endsAt: new Date(now.getTime() + 60_000),
                verifiedAt: now,
              },
            },
          }),
        ),
      );
      expect(restored.changed).toBe(true);
      const [assignment] = await Effect.runPromise(db.all(tables.synza_subscriptions));
      expect(assignment!.effectiveAt).toEqual(start);
      expect(assignment!.coverageStartsAt).toEqual(now);
      expect(await Effect.runPromise(db.all(tables.synza_entitlements))).toEqual([
        state.allocation,
      ]);
      expect(await Effect.runPromise(db.all(tables.synza_report_receipts))).toEqual([
        state.receipt,
      ]);
      expect(await Effect.runPromise(db.all(tables.synza_purchases))).toEqual([]);
      await Effect.runPromise(
        billingTransaction(db, (tx) =>
          tx.update(tables.synza_subscriptions, state.assignment.id, { endedAt: now }),
        ),
      );
      const historical = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          completeAssignmentLifecycle(tx, tables, state.assignment.id, {
            now,
            occupancy: store,
            evidence: {
              kind: "service",
              customerRowId: state.customer.id,
              planVersionId: state.version.id,
              verifiedAt: now,
              coverage: {
                startsAt: now,
                endsAt: new Date(now.getTime() + 120_000),
                verifiedAt: now,
              },
            },
          }),
        ),
      );
      expect(historical.changed).toBe(false);
      expect(await Effect.runPromise(db.all(tables.synza_entitlements))).toEqual([
        state.allocation,
      ]);
      expect(await Effect.runPromise(db.all(tables.synza_report_receipts))).toEqual([
        state.receipt,
      ]);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[customers#Free defaults]], [[subscriptions#External changes]]
  it("accepts termination and eligible defaults together and never repeats the default grant", async () => {
    const { jazz, db, tables } = await billingStorage();
    try {
      const now = new Date();
      const state = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(tables.synza_customers, {
              customerId: "termination",
            });
            const version = yield* tx.insert(tables.synza_products, {
              planId: "paid",
              version: 1n,
              groupId: "tier",
              amountMinor: 1000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: now,
            });
            const fallback = yield* tx.insert(tables.synza_products, {
              planId: "free",
              version: 1n,
              groupId: "tier",
              isDefault: true,
              publishedAt: now,
            });
            const assignment = yield* tx.insert(tables.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: version.id,
              effectiveAt: new Date(now.getTime() - 120_000),
              coverageEndsAt: new Date(now.getTime() + 60_000),
            });
            return { customer, version, fallback, assignment };
          }),
        ),
      );
      const store = purchaseStore(tables, {
        hasUnresolvedRequests: () => Effect.succeed(false),
        readSource: () => Effect.succeed({ hasBinding: true, futureIntent: "none" as const }),
      });
      const finish = () =>
        billingTransaction(db, (tx) =>
          completeAssignmentLifecycle(tx, tables, state.assignment.id, {
            now,
            occupancy: store,
            occupiedPlanVersions: () => Effect.succeed([]),
            evidence: {
              kind: "terminated",
              customerRowId: state.customer.id,
              planVersionId: state.version.id,
              verifiedAt: now,
              terminatedAt: now,
            },
          }),
        );
      const result = await Effect.runPromise(finish());
      expect(result.changed).toBe(true);
      expect(result.defaultAssignments).toEqual([
        { id: expect.any(String), planVersionId: state.fallback.id },
      ]);
      const accepted = await Effect.runPromise(db.all(tables.synza_subscriptions));
      expect(accepted).toHaveLength(2);
      expect(accepted.find((row) => row.id === state.assignment.id)!.endedAt).toEqual(now);
      expect(await Effect.runPromise(finish())).toEqual({
        assignmentId: state.assignment.id,
        changed: false,
        defaultAssignments: [],
      });
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toEqual(accepted);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[subscriptions#External schedule closure]], [[purchases#Reentry and replay]]
  it("replays retired schedule closure and rejects delayed activation without rewriting history", async () => {
    const { jazz, db, tables } = await billingStorage();
    try {
      const now = new Date();
      const boundary = new Date(now.getTime() + 60_000);
      const state = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(tables.synza_customers, {
              customerId: "closed-schedule",
            });
            const paid = yield* tx.insert(tables.synza_products, {
              planId: "paid",
              version: 1n,
              groupId: "tier",
              amountMinor: 1000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: now,
            });
            const free = yield* tx.insert(tables.synza_products, {
              planId: "free",
              version: 1n,
              groupId: "tier",
              publishedAt: now,
            });
            const source = yield* tx.insert(tables.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: paid.id,
              effectiveAt: new Date(now.getTime() - 1000),
              coverageEndsAt: boundary,
            });
            const target = yield* tx.insert(tables.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: free.id,
              sourceAssignmentId: source.id,
              scheduledFor: boundary,
            });
            const purchase = yield* tx.insert(tables.synza_purchases, {
              customerId: customer.id,
              planVersionId: free.id,
              sourceAssignmentId: source.id,
              resultAssignmentId: target.id,
              outcome: "scheduled",
              requestKey: "closed",
              admittedAt: now,
            });
            return { customer, source, target, purchase, free };
          }),
        ),
      );
      const store = purchaseStore(tables, {
        hasUnresolvedRequests: () => Effect.succeed(false),
        readSource: () => Effect.succeed({ hasBinding: true, futureIntent: "none" as const }),
      });
      const close = () =>
        billingTransaction(db, (tx) =>
          completeAssignmentLifecycle(tx, tables, state.target.id, {
            now,
            occupancy: store,
            evidence: {
              kind: "scheduleClosed",
              customerRowId: state.customer.id,
              planVersionId: state.free.id,
              verifiedAt: now,
            },
          }),
        );
      expect((await Effect.runPromise(close())).changed).toBe(true);
      const retired = await Effect.runPromise(db.all(tables.synza_subscriptions));
      const repeated = await Effect.runPromise(close());
      expect(repeated.changed).toBe(false);
      const delayed = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          completePurchase(tx, tables, state.purchase.id, {
            now: boundary,
            occupancy: store,
            evidence: {
              kind: "scheduledService",
              customerRowId: state.customer.id,
              planVersionId: state.free.id,
              sourceAssignmentId: state.source.id,
              verifiedAt: now,
              assignmentId: state.target.id,
              coverage: null,
              sourceCancellation: {
                assignmentId: state.source.id,
                endsAt: boundary,
                verifiedAt: now,
              },
            },
          }),
        ).pipe(Effect.flip),
      );
      expect(delayed).toBeInstanceOf(CompletionConflict);
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toEqual(retired);
      expect((await Effect.runPromise(db.all(tables.synza_purchases)))[0]!.outcome).toBe(
        "scheduled",
      );
      expect(await Effect.runPromise(db.all(tables.synza_entitlements))).toEqual([]);
    } finally {
      await jazz.close();
    }
  });
});
