import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction, SynzaError } from "synza/effect";

import { makeBillingReads } from "#billing/billing.read.ts";
import { readAssignmentObservation } from "#subscription/observation.storage.ts";
import { readSourceOperation } from "#subscription/purchase.storage.ts";
import { readPurchaseLinks, readPurchaseOperations } from "#subscription/purchaseReader.storage.ts";
import { readAppliedTerms, readObservedPeriod } from "#subscription/subscriptionFacts.ts";

import {
  billingState,
  openWebhookStore,
  insertPurchase,
  readStripePurchase,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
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
        updateStripePurchase(tx, seed.sourceOperationId, {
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
      insertPurchase(
        tx,
        {
          customerId: seed.customerRowId,
          planVersionId: seed.paidVersionId,
          requestKey: crypto.randomUUID(),
          outcome: "accepted",
          sourceAssignmentId: seed.sourceAssignmentId,
          resultAssignmentId: seed.sourceAssignmentId,
          admittedAt: new Date(sourceStartsAt),
        },
        {},
      ),
    );
    yield* billingTransaction(db, (tx) =>
      updateStripePurchase(tx, seed.sourceOperationId, {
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

it.effect("ignores malformed unrelated pending transport when reading accepted summaries", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedScheduledFree(db);
    yield* billingTransaction(db, (tx) =>
      updateStripePurchase(tx, seed.operationId, {
        pendingKind: "checkout",
        pendingSuccessUrl: null,
        pendingCancelUrl: null,
      }),
    );
    const before = yield* billingState(db);
    const links = yield* billingTransaction(db, (tx) =>
      readPurchaseLinks(tx, app, { id: seed.operationId }),
    );
    assert.lengthOf(links, 1);
    assert.strictEqual(links[0]!.id, seed.operationId);
    assert.strictEqual(links[0]!.pendingKind, "checkout");
    const result = yield* billingTransaction(db, (tx) =>
      makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
        { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
        { id: seed.targetAssignmentId, planVersionId: seed.freeVersionId },
      ]),
    );
    assert.strictEqual(result.get(seed.sourceAssignmentId)?.billingStatus, "active");
    assert.isFalse(result.has(seed.targetAssignmentId));
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
it.effect.each([
  { reader: "source", version: "same", extension: "present" },
  { reader: "source", version: "different", extension: "present" },
  { reader: "summary", version: "same", extension: "present" },
  { reader: "summary", version: "different", extension: "present" },
  { reader: "source", version: "same", extension: "missing" },
  { reader: "summary", version: "same", extension: "missing" },
  { reader: "source", version: "same", extension: "soleMissing" },
  { reader: "summary", version: "same", extension: "soleMissing" },
] as const)(
  "rejects invalid creator ownership through $reader with $version version and $extension extension",
  ({ reader, version, extension }) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          if (extension === "soleMissing") {
            const owner = yield* readStripePurchase(tx, seed.sourceOperationId);
            yield* tx.delete(app.synza_stripe_subscription, owner.id);
            return;
          }
          const competing = yield* insertPurchase(
            tx,
            {
              customerId: seed.customerRowId,
              planVersionId: version === "same" ? seed.paidVersionId : seed.freeVersionId,
              requestKey: crypto.randomUUID(),
              outcome: "accepted",
              resultAssignmentId: seed.sourceAssignmentId,
              admittedAt: new Date(sourceStartsAt),
            },
            { subscriptionId: version === "same" ? null : seed.subscriptionId },
          );
          if (extension === "missing")
            yield* tx.delete(app.synza_stripe_subscription, competing.stripeId);
        }),
      );
      const before = yield* billingState(db);
      const result = yield* Effect.result(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            if (reader === "summary") {
              yield* makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
                { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
              ]);
            } else {
              const assignments = yield* tx.all(
                app.synza_subscriptions.where({ id: seed.sourceAssignmentId }),
              );
              yield* readSourceOperation(tx, app, seed.customerRowId, assignments[0]!);
            }
          }),
        ),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert(result.failure instanceof SynzaError);
        assert.strictEqual(
          result.failure.code,
          reader === "summary" ? "INTERNAL_ERROR" : "OUTCOME_UNKNOWN",
        );
      }
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
);

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
it.effect.each([
  { reader: "id", initialOnly: false, foreignOnly: false },
  { reader: "customer", initialOnly: false, foreignOnly: false },
  { reader: "observation", initialOnly: false, foreignOnly: false },
  { reader: "observation", initialOnly: true, foreignOnly: false },
  { reader: "source", initialOnly: true, foreignOnly: false },
  { reader: "observation", initialOnly: true, foreignOnly: true },
  { reader: "source", initialOnly: true, foreignOnly: true },
] as const)(
  "rejects foreign creator ownership: $reader, initialOnly=$initialOnly, foreignOnly=$foreignOnly",
  ({ reader, initialOnly, foreignOnly }) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          if (initialOnly) {
            const extensions = yield* tx.all(
              app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
            );
            for (const extension of extensions)
              yield* tx.delete(app.synza_stripe_subscription, extension.id);
            yield* tx.delete(app.synza_purchases, seed.operationId);
          }
          if (foreignOnly) {
            const extensions = yield* tx.all(
              app.synza_stripe_subscription.where({ purchaseId: seed.sourceOperationId }),
            );
            for (const extension of extensions)
              yield* tx.delete(app.synza_stripe_subscription, extension.id);
            yield* tx.delete(app.synza_purchases, seed.sourceOperationId);
          }
          const foreignCustomer = yield* tx.insert(app.synza_customers, {
            customerId: "foreign-creator",
          });
          yield* insertPurchase(
            tx,
            {
              customerId: foreignCustomer.id,
              planVersionId: seed.paidVersionId,
              requestKey: crypto.randomUUID(),
              outcome: "accepted",
              resultAssignmentId: seed.sourceAssignmentId,
              admittedAt: new Date(sourceStartsAt),
            },
            { subscriptionId: seed.subscriptionId },
          );
        }),
      );
      const before = yield* billingState(db);
      const result = yield* Effect.result(
        billingTransaction(db, (tx) =>
          reader === "source"
            ? Effect.gen(function* () {
                const assignments = yield* tx.all(
                  app.synza_subscriptions.where({ id: seed.sourceAssignmentId }),
                );
                yield* readSourceOperation(tx, app, seed.customerRowId, assignments[0]!);
              })
            : reader === "observation"
              ? readAssignmentObservation(tx, app, {
                  customerId: seed.customerRowId,
                  assignmentId: seed.sourceAssignmentId,
                  planVersionId: seed.paidVersionId,
                  subscriptionId: seed.subscriptionId,
                }).pipe(Effect.asVoid)
              : readPurchaseOperations(
                  tx,
                  app,
                  reader === "id" ? { id: seed.operationId } : { customerId: seed.customerRowId },
                ).pipe(Effect.asVoid),
        ),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert(result.failure instanceof SynzaError);
        assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
      }
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
);

it.effect("keeps assignment observations independent of source-only operations", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedScheduledFree(db);
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* updateStripePurchase(tx, seed.operationId, {
          // A source observation cannot establish these target facts.
          status: "canceled",
          subscriptionId: seed.subscriptionId,
        });
        yield* insertPurchase(
          tx,
          {
            customerId: seed.customerRowId,
            planVersionId: seed.freeVersionId,
            requestKey: crypto.randomUUID(),
            outcome: "unresolved",
            sourceAssignmentId: seed.sourceAssignmentId,
            admittedAt: new Date(sourceStartsAt),
          },
          {},
        );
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
      updateStripePurchase(tx, seed.sourceOperationId, {
        cancelAtPeriodEnd: null,
      }),
    );
    const unknown = yield* read();
    assert.isNull(unknown.get(seed.sourceAssignmentId)!.cancelAtPeriodEnd);
    assert.strictEqual(unknown.get(seed.sourceAssignmentId)!.billingStatus, "active");
    assert.isFalse(unknown.has(seed.targetAssignmentId));
  }),
);
