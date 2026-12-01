import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction, SynzaError } from "synza/effect";

import { makeBillingReads } from "#billing/billing.read.ts";
import { readAppliedTerms, readObservedPeriod } from "#subscription/subscriptionFacts.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { seedScheduledFree, sourceStartsAt, boundary } from "../fixtures/scheduledFree.fixture.ts";

it("rejects partial native applied terms and periods without an exact applied item", () => {
  const absent = {
    appliedSubscriptionItemId: null,
    appliedPriceId: null,
    currentPeriodStartAt: null,
    currentPeriodEndAt: null,
  };
  assert.isNull(readAppliedTerms(absent));
  assert.isNull(readObservedPeriod(absent));
  const complete = {
    appliedSubscriptionItemId: "si_exact",
    appliedPriceId: "price_exact",
    currentPeriodStartAt: new Date(sourceStartsAt),
    currentPeriodEndAt: new Date(boundary),
  };
  assert.throws(() => readAppliedTerms({ ...complete, appliedPriceId: null }));
  assert.throws(() => readAppliedTerms({ ...complete, appliedSubscriptionItemId: "" }));
  assert.throws(() => readObservedPeriod({ ...complete, currentPeriodStartAt: null }));
  assert.throws(() => readObservedPeriod({ ...complete, currentPeriodEndAt: null }));
  assert.throws(() => readObservedPeriod({ ...complete, currentPeriodStartAt: new Date(NaN) }));
  assert.throws(() =>
    readObservedPeriod({ ...complete, currentPeriodEndAt: new Date(sourceStartsAt) }),
  );
  assert.throws(() =>
    readObservedPeriod({
      ...complete,
      appliedSubscriptionItemId: null,
      appliedPriceId: null,
    }),
  );
});

// @lat: [[billingReads#Customer summaries]]
it.effect(
  "maps exact accepted assignment items without copying source observations to scheduled targets",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
          currentPeriodStartAt: new Date(sourceStartsAt),
          currentPeriodEndAt: new Date(boundary),
        }),
      );
      const before = yield* billingState(db);
      const result = yield* billingTransaction(db, (tx) =>
        makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
          { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
          { id: seed.targetAssignmentId, planVersionId: seed.freeVersionId },
        ]),
      );
      assert.deepStrictEqual(
        [...result],
        [
          [
            seed.sourceAssignmentId,
            {
              billingStatus: "active",
              currentPeriodStart: new Date(sourceStartsAt),
              currentPeriodEnd: new Date(boundary),
              cancelAtPeriodEnd: false,
            },
          ],
        ],
      );
      assert.deepStrictEqual(yield* billingState(db), before);
      const mismatched = yield* billingTransaction(db, (tx) =>
        makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
          { id: seed.sourceAssignmentId, planVersionId: seed.freeVersionId },
        ]),
      );
      assert.strictEqual(mismatched.size, 0);
    }),
);

it.effect("preserves status and cancellation when the exact item has no period observation", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedScheduledFree(db);
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_subscription, {
        customerId: seed.customerRowId,
        planVersionId: seed.paidVersionId,
        requestedTransition: "resume",
        outcome: "accepted",
        resultAssignmentId: seed.sourceAssignmentId,
        subscriptionId: seed.subscriptionId,
        cancelAtPeriodEnd: false,
        recordedAt: new Date(sourceStartsAt),
        updatedAt: new Date(boundary),
      }),
    );
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
        currentPeriodStartAt: null,
        currentPeriodEndAt: null,
      }),
    );
    const result = yield* billingTransaction(db, (tx) =>
      makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
        { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
      ]),
    );
    assert.deepStrictEqual(result.get(seed.sourceAssignmentId), {
      billingStatus: "active",
      cancelAtPeriodEnd: false,
      currentPeriodStart: null,
      currentPeriodEnd: null,
    });
  }),
);

it.effect("does not choose a conflicting resume alias by unrelated updatedAt", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedScheduledFree(db);
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_subscription, {
        customerId: seed.customerRowId,
        planVersionId: seed.paidVersionId,
        requestedTransition: "resume",
        outcome: "accepted",
        resultAssignmentId: seed.sourceAssignmentId,
        subscriptionId: seed.subscriptionId,
        cancelAtPeriodEnd: true,
        recordedAt: new Date(sourceStartsAt),
        updatedAt: new Date(boundary),
      }),
    );
    const error = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
          { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
        ]),
      ),
    );
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "INTERNAL_ERROR");
  }),
);

it.effect.each(["item", "price"] as const)(
  "rejects conflicting immutable %s identities before merging alias observations",
  (different) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const itemId = different === "item" ? "si_other" : seed.subscriptionItemId;
      yield* billingTransaction(db, (tx) =>
        tx.insert(app.synza_stripe_subscription, {
          customerId: seed.customerRowId,
          planVersionId: seed.paidVersionId,
          requestedTransition: "resume",
          outcome: "accepted",
          resultAssignmentId: seed.sourceAssignmentId,
          subscriptionId: seed.subscriptionId,
          appliedSubscriptionItemId: itemId,
          appliedPriceId: different === "price" ? "price_other" : seed.stripePriceId,
          currentPeriodStartAt: new Date(sourceStartsAt),
          currentPeriodEndAt: new Date(boundary),
          recordedAt: new Date(sourceStartsAt),
          updatedAt: new Date(boundary),
        }),
      );
      const before = yield* billingState(db);
      const result = yield* Effect.result(
        billingTransaction(db, (tx) =>
          makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
            { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
          ]),
        ),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert(result.failure instanceof SynzaError);
        assert.strictEqual(result.failure.code, "INTERNAL_ERROR");
      }
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
);

it.effect(
  "keeps assignment observations independent of source-only operations and timestamps",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
            updatedAt: new Date(boundary + 1),
            // A source observation cannot establish these target facts.
            status: "canceled",
            subscriptionId: seed.subscriptionId,
          });
          yield* tx.insert(app.synza_stripe_subscription, {
            customerId: seed.customerRowId,
            planVersionId: seed.freeVersionId,
            requestedTransition: "selectPlan",
            outcome: "unresolved",
            sourceAssignmentId: seed.sourceAssignmentId,
            sourceSubscriptionId: seed.subscriptionId,
            recordedAt: new Date(sourceStartsAt),
            updatedAt: new Date(boundary),
          });
        }),
      );
      const read = () =>
        billingTransaction(db, (tx) =>
          makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
            { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
            { id: seed.targetAssignmentId, planVersionId: seed.freeVersionId },
          ]),
        );
      const established = yield* read();
      assert.strictEqual(established.get(seed.sourceAssignmentId)!.cancelAtPeriodEnd, false);
      assert.strictEqual(established.get(seed.sourceAssignmentId)!.billingStatus, "active");
      assert.isFalse(established.has(seed.targetAssignmentId));
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
          cancelAtPeriodEnd: null,
        }),
      );
      const unknown = yield* read();
      assert.isNull(unknown.get(seed.sourceAssignmentId)!.cancelAtPeriodEnd);
      assert.strictEqual(unknown.get(seed.sourceAssignmentId)!.billingStatus, "active");
      assert.isFalse(unknown.has(seed.targetAssignmentId));
    }),
);
