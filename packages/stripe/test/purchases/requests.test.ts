import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import { describe, expect, it } from "vitest";

import { billingTransaction } from "synza/jazz";

import { app } from "../../src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../src/jazz/managed-app/jazz.permissions.json" with { type: "json" };
import { makePaidTransitionStore } from "../../src/purchases/requests.ts";
import { completePurchase, purchaseCompletionStore } from "../../src/purchases/state.ts";

async function preparedSchedule() {
  const jazz = await createJazz({ app, permissions, store: memory() }).ready();
  const db = Jazz.fromDb(jazz.db);
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const boundary = new Date(now.getTime() + 60_000);
  const state = await Effect.runPromise(
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const customer = yield* tx.insert(app.synza_customers, { customerId: "schedule" });
        yield* tx.insert(app.synza_stripe_customer, {
          customerId: customer.id,
          stripeCustomerId: "cus_test",
          accountId: "acct_test",
          livemode: false,
        });
        const sourceVersion = yield* tx.insert(app.synza_products, {
          planId: "source",
          version: 1n,
          groupId: "tier",
          amountMinor: 2000n,
          currency: "usd",
          billingInterval: "month",
          taxTreatment: "exclusive",
          publishedAt: now,
        });
        const targetVersion = yield* tx.insert(app.synza_products, {
          planId: "target",
          version: 1n,
          groupId: "tier",
          amountMinor: 1000n,
          currency: "usd",
          billingInterval: "month",
          taxTreatment: "exclusive",
          publishedAt: now,
        });
        for (const [version, price] of [
          [sourceVersion, "price_source"],
          [targetVersion, "price_target"],
        ] as const) {
          yield* tx.insert(app.synza_stripe_product, {
            planId: version.planId,
            planVersionId: version.id,
            publicationScope: "acct_test:false",
            stripeProductId: `prod_${price}`,
            stripePriceId: price,
            mappingVerifiedAt: now,
          });
        }
        const source = yield* tx.insert(app.synza_subscriptions, {
          customerId: customer.id,
          planVersionId: sourceVersion.id,
          effectiveAt: now,
          coverageStartsAt: now,
          coverageEndsAt: boundary,
        });
        const creator = yield* tx.insert(app.synza_purchases, {
          customerId: customer.id,
          planVersionId: sourceVersion.id,
          requestKey: "source",
          outcome: "accepted",
          resultAssignmentId: source.id,
          admittedAt: now,
        });
        yield* tx.insert(app.synza_stripe_subscription, {
          purchaseId: creator.id,
          subscriptionId: "sub_source",
          appliedSubscriptionItemId: "si_source",
          status: "active",
          cancelAtPeriodEnd: false,
          currentPeriodStartAt: now,
          currentPeriodEndAt: boundary,
        });
        const purchase = yield* tx.insert(app.synza_purchases, {
          customerId: customer.id,
          planVersionId: targetVersion.id,
          sourceAssignmentId: source.id,
          requestKey: "target",
          outcome: "unresolved",
          replacementTiming: "periodEnd",
          admittedAt: now,
        });
        yield* tx.insert(app.synza_stripe_subscription, {
          purchaseId: purchase.id,
          preparedSourcePeriodStartsAt: now,
          preparedSourcePeriodEndsAt: boundary,
          preparedSourceBillingCycleAnchorAt: now,
        });
        return { purchase, now, boundary };
      }),
    ),
  );
  const store = makePaidTransitionStore({
    db,
    tables: app,
    operationId: state.purchase.id,
    accountId: "acct_test",
    livemode: false,
    acceptClearance: () => Effect.void,
  });
  return { jazz, db, store, ...state };
}

describe("retained schedule requests", () => {
  // @lat: [[application#Acceptance composition]], [[purchases#Reentry and replay]]
  it("rolls back core scheduling when adapter evidence fails and replays one accepted target", async () => {
    const fixture = await preparedSchedule();
    try {
      const completion = {
        now: new Date(),
        occupancy: purchaseCompletionStore(app),
        evidence: {
          kind: "futureTerms" as const,
          customerRowId: fixture.purchase.customerId,
          planVersionId: fixture.purchase.planVersionId,
          sourceAssignmentId: fixture.purchase.sourceAssignmentId,
          verifiedAt: fixture.now,
          scheduledFor: fixture.boundary,
          replacedPurchases: [],
        },
      };
      // Narrow fault between staged core completion and adapter evidence writes.
      const rejected = await Effect.runPromise(
        billingTransaction(fixture.db, (tx) =>
          completePurchase(tx, app, fixture.purchase.id, completion).pipe(
            Effect.andThen(Effect.fail("adapter-evidence-failed")),
          ),
        ).pipe(Effect.flip),
      );
      expect(rejected).toBe("adapter-evidence-failed");
      expect(await Effect.runPromise(fixture.db.all(app.synza_subscriptions))).toHaveLength(1);
      const before = await Effect.runPromise(fixture.db.all(app.synza_purchases));
      expect(before.find((row) => row.id === fixture.purchase.id)?.outcome).toBe("unresolved");
      const accepted = await Effect.runPromise(
        billingTransaction(fixture.db, (tx) =>
          completePurchase(tx, app, fixture.purchase.id, completion),
        ),
      );
      expect(accepted).toMatchObject({ outcome: "scheduled", changed: true });
      const replay = await Effect.runPromise(
        billingTransaction(fixture.db, (tx) =>
          completePurchase(tx, app, fixture.purchase.id, completion),
        ),
      );
      expect(replay).toEqual({ ...accepted, changed: false });
      expect(await Effect.runPromise(fixture.db.all(app.synza_subscriptions))).toHaveLength(2);
      expect(await Effect.runPromise(fixture.db.all(app.synza_entitlements))).toEqual([]);
    } finally {
      await fixture.jazz.close();
    }
  });

  // @lat: [[stripeExecution#Subscription change coordination]]
  it("freezes the source once and reentry never samples mutable phase settings", async () => {
    const fixture = await preparedSchedule();
    try {
      const phase = {
        start_date: fixture.now.getTime() / 1000,
        end_date: fixture.boundary.getTime() / 1000,
        items: [{ price: "price_source", quantity: 1, discounts: [] }],
        metadata: {},
        proration_behavior: "none",
        description: "",
      };
      const original = await Effect.runPromise(
        fixture.store.prepare({
          kind: "updateSchedule",
          scheduleId: "sub_sched_original",
          priceId: "price_target",
          sourcePhase: () => phase,
        }),
      );
      expect(original.send).toBe(true);
      const replay = await Effect.runPromise(
        fixture.store.prepare({
          kind: "updateSchedule",
          scheduleId: "sub_sched_original",
          priceId: "price_target",
          sourcePhase: () => {
            throw new Error("Reentry recaptured mutable settings");
          },
        }),
      );
      expect(replay.send).toBe(false);
      expect(replay.request).toEqual(original.request);
      expect(replay.request.parameters.phases).toEqual([
        phase,
        expect.objectContaining({ items: [{ price: "price_target", quantity: 1 }] }),
      ]);
      expect(await Effect.runPromise(fixture.db.all(app.synza_subscriptions))).toHaveLength(1);
      expect(await Effect.runPromise(fixture.db.all(app.synza_entitlements))).toEqual([]);
    } finally {
      await fixture.jazz.close();
    }
  });

  // @lat: [[stripeExecution#Completion and recovery]]
  it("fences retry by sender revision and retires only confirmed stopped requests", async () => {
    const fixture = await preparedSchedule();
    try {
      const original = await Effect.runPromise(
        fixture.store.prepare({
          kind: "createSchedule",
          sourceSubscriptionId: "sub_source",
        }),
      );
      expect(await Effect.runPromise(fixture.store.claimRetry(original.request))).toBeUndefined();
      await Effect.runPromise(fixture.store.finish(original.request));
      const stopped = (await Effect.runPromise(fixture.store.read())).request!;
      expect(stopped.senderRevision).not.toBeNull();
      const retry = await Effect.runPromise(fixture.store.claimRetry(stopped));
      expect(retry?.senderRevision).toBeNull();
      expect(retry?.requestId).toBe(original.request.requestId);
      await expect(
        Effect.runPromise(
          fixture.store.confirm(stopped, "sub_sched_original", undefined, stopped.senderRevision!),
        ),
      ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      await Effect.runPromise(fixture.store.finish(retry!));
      const latest = (await Effect.runPromise(fixture.store.read())).request!;
      expect(latest.senderRevision).not.toBe(stopped.senderRevision);
      await Effect.runPromise(
        fixture.store.confirm(latest, "sub_sched_original", undefined, latest.senderRevision!),
      );
      const accepted = await Effect.runPromise(fixture.store.read());
      expect(accepted.request).toBeUndefined();
      expect(accepted.operation.scheduleCreated).toBe(true);
      expect(accepted.originalScheduleId).toBe("sub_sched_original");
      expect(await Effect.runPromise(fixture.db.all(app.synza_subscriptions))).toHaveLength(1);
    } finally {
      await fixture.jazz.close();
    }
  });
});
