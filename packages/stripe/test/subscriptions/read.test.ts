import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import { describe, expect, it } from "vitest";

import { billingTransaction } from "synza/jazz";

import { app } from "../../src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../src/jazz/managed-app/jazz.permissions.json" with { type: "json" };
import { makeSubscriptionRead } from "../../src/subscriptions/read.ts";

describe("accepted subscription observations", () => {
  // @lat: [[billingReads#Customer summaries]], [[subscriptions#Assignment identity]]
  it("reads the exact assignment owner when replacements share one provider subscription", async () => {
    const jazz = await createJazz({ app, permissions, store: memory() }).ready();
    const db = Jazz.fromDb(jazz.db);
    try {
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const state = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(app.synza_customers, { customerId: "observed" });
            const version = yield* tx.insert(app.synza_products, {
              planId: "paid",
              version: 1n,
              amountMinor: 1000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: now,
            });
            const source = yield* tx.insert(app.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: version.id,
              effectiveAt: now,
            });
            const target = yield* tx.insert(app.synza_subscriptions, {
              customerId: customer.id,
              planVersionId: version.id,
              sourceAssignmentId: source.id,
              effectiveAt: now,
            });
            for (const [assignment, canceled] of [
              [source, true],
              [target, false],
            ] as const) {
              const purchase = yield* tx.insert(app.synza_purchases, {
                customerId: customer.id,
                planVersionId: version.id,
                requestKey: assignment.id,
                outcome: "accepted",
                resultAssignmentId: assignment.id,
                admittedAt: now,
              });
              yield* tx.insert(app.synza_stripe_subscription, {
                purchaseId: purchase.id,
                subscriptionId: "sub_shared",
                appliedSubscriptionItemId: "si_shared",
                status: canceled ? "canceled" : "active",
                cancelAtPeriodEnd: canceled,
                currentPeriodStartAt: now,
                currentPeriodEndAt: new Date(now.getTime() + 60_000),
              });
            }
            return { customer, source, target };
          }),
        ),
      );
      const before = await Effect.runPromise(db.all(app.synza_stripe_subscription));
      const observations = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          makeSubscriptionRead(app)(tx, state.customer.id, [state.source, state.target]),
        ),
      );
      expect(observations.get(state.source.id)).toMatchObject({
        billingStatus: "canceled",
        cancelAtPeriodEnd: true,
      });
      expect(observations.get(state.target.id)).toMatchObject({
        billingStatus: "active",
        cancelAtPeriodEnd: false,
      });
      expect(await Effect.runPromise(db.all(app.synza_stripe_subscription))).toEqual(before);
      expect(await Effect.runPromise(db.all(app.synza_entitlements))).toEqual([]);
    } finally {
      await jazz.close();
    }
  });
});
