import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";

import { billingTransaction, clearFutureAssignment, SynzaError } from "synza/effect";

import { makeBillingReads } from "#billing/billing.read.ts";
import { acceptAssignmentObservation } from "#subscription/observation.storage.ts";
import { continuePaidPurchase } from "#subscription/paidPurchase.service.ts";
import { prepareSubscriptionReconciliation } from "#subscription/reconciliation.service.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  assertRenewedAllowances,
  makeInvoicePaidTransport,
  renewalEndsAt,
  seedInvoicePaid,
} from "../fixtures/invoicePaid.fixture.ts";
import {
  boundary,
  makeScheduledFreeTransport,
  seedScheduledFree,
  sourceStartsAt,
} from "../fixtures/scheduledFree.fixture.ts";
import { makeUpgradeTransport, seedUpgradePurchase } from "../fixtures/upgradePurchase.fixture.ts";

const purchaseDestinations = {
  successUrl: "https://example.test/success",
  cancelUrl: "https://example.test/cancel",
  approvedReturnOrigins: ["https://example.test"],
};

it.effect.each(["unrelated", "missing", "ambiguous"] as const)(
  "accepts only one exact applied-item period: %s",
  (scenario) =>
    Effect.gen(function* () {
      const { db, seed, alias } = yield* seedAliases();
      const before = yield* billingState(db);
      const matching = {
        subscriptionItemId: seed.subscriptionItemId,
        periodStartAt: new Date(sourceStartsAt + 1000).toISOString(),
        periodEndAt: new Date(boundary).toISOString(),
      };
      const unrelated = { ...matching, subscriptionItemId: "si_unrelated" };
      const itemPeriods =
        scenario === "missing"
          ? [unrelated]
          : scenario === "ambiguous"
            ? [matching, matching]
            : [unrelated, matching];
      const result = yield* Effect.result(
        billingTransaction(db, (tx) =>
          acceptAssignmentObservation(
            tx,
            app,
            {
              customerId: seed.customerRowId,
              assignmentId: seed.sourceAssignmentId,
              planVersionId: seed.paidVersionId,
              subscriptionId: seed.subscriptionId,
            },
            {
              status: "past_due",
              cancelAtPeriodEnd: true,
              itemPeriods,
              updatedAt: new Date(boundary),
            },
          ),
        ),
      );
      if (scenario === "unrelated") {
        assert.strictEqual(result._tag, "Success");
        const rows = (yield* billingState(db)).stripeSubscriptions.filter(
          (row) => row.resultAssignmentId === seed.sourceAssignmentId,
        );
        assert.sameMembers(
          rows.map((row) => row.id),
          [seed.sourceOperationId, alias.id],
        );
        for (const row of rows) {
          assert.deepStrictEqual(row.currentPeriodStartAt, new Date(sourceStartsAt + 1000));
          assert.deepStrictEqual(row.currentPeriodEndAt, new Date(boundary));
          assert.strictEqual(row.status, "past_due");
          assert.strictEqual(row.cancelAtPeriodEnd, true);
        }
      } else {
        assert.strictEqual(result._tag, "Failure");
        assert.deepStrictEqual(yield* billingState(db), before);
      }
    }),
);

const seedAliases = Effect.fnUntraced(function* () {
  const db = yield* openWebhookStore();
  const seed = yield* seedScheduledFree(db);
  const alias = yield* billingTransaction(db, (tx) =>
    tx.insert(app.synza_stripe_subscription, {
      customerId: seed.customerRowId,
      planVersionId: seed.paidVersionId,
      requestedTransition: "resume",
      outcome: "accepted",
      sourceAssignmentId: seed.sourceAssignmentId,
      resultAssignmentId: seed.sourceAssignmentId,
      subscriptionId: seed.subscriptionId,
      appliedSubscriptionItemId: seed.subscriptionItemId,
      appliedPriceId: seed.stripePriceId,
      cancelAtPeriodEnd: false,
      currentPeriodStartAt: new Date(sourceStartsAt),
      currentPeriodEndAt: new Date(boundary),
      recordedAt: new Date(sourceStartsAt),
      updatedAt: new Date(sourceStartsAt),
    }),
  );
  const transport = makeScheduledFreeTransport({
    ...seed,
    operationId: seed.sourceOperationId,
    freeVersionId: seed.paidVersionId,
  });
  const options = {
    db,
    tables: app,
    apiKey: "unused-local-key",
    stripeConfig: { httpClient: transport.httpClient },
  };
  const prepare = () =>
    prepareSubscriptionReconciliation(options, {
      kind: "lifecycle",
      operationId: seed.sourceOperationId,
    });
  const read = () =>
    billingTransaction(db, (tx) =>
      makeBillingReads(app).subscriptions(tx, seed.customerRowId, [
        { id: seed.sourceAssignmentId, planVersionId: seed.paidVersionId },
        { id: seed.targetAssignmentId, planVersionId: seed.freeVersionId },
      ]),
    );
  return { db, seed, alias, transport, prepare, read };
});

// @lat: [[billingReads#Customer summaries]]
// Real Jazz acceptance with the existing read-only Stripe transport double.
it.effect("propagates lifecycle periods and cancellation across exact resume aliases only", () =>
  Effect.gen(function* () {
    const { db, seed, alias, transport, prepare, read } = yield* seedAliases();
    transport.item.current_period_end += 86400;
    transport.subscription.cancel_at = transport.item.current_period_end;
    const before = yield* billingState(db);
    const accept = yield* prepare();
    yield* billingTransaction(db, accept);
    const result = yield* read();
    assert.deepStrictEqual(result.get(seed.sourceAssignmentId), {
      billingStatus: "active",
      cancelAtPeriodEnd: true,
      currentPeriodStart: new Date(sourceStartsAt),
      currentPeriodEnd: new Date(boundary + 86400000),
    });
    assert.isFalse(result.has(seed.targetAssignmentId));
    const after = yield* billingState(db);
    assert.deepStrictEqual(
      after.stripeSubscriptions.find((row) => row.id === seed.operationId),
      before.stripeSubscriptions.find((row) => row.id === seed.operationId),
    );
    const observedAlias = after.stripeSubscriptions.find((row) => row.id === alias.id)!;
    assert.strictEqual(observedAlias.status, "active");
    assert.strictEqual(observedAlias.cancelAtPeriodEnd, true);
    // Unrelated payment-default writes must not change which observation wins.
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_subscription, alias.id, {
        defaultPaymentMethodId: "pm_other",
        syncedAt: new Date(boundary + 1),
        updatedAt: new Date(boundary + 1),
      }),
    );
    assert.deepStrictEqual(yield* read(), result);
    yield* billingTransaction(db, (tx) =>
      clearFutureAssignment(tx, app, {
        customerRowId: seed.customerRowId,
        sourceAssignmentId: seed.sourceAssignmentId,
        futureAssignmentId: seed.targetAssignmentId,
        now: new Date(sourceStartsAt),
      }),
    );
    transport.subscription.cancel_at_period_end = false;
    transport.subscription.cancel_at = null;
    yield* billingTransaction(db, yield* prepare());
    assert.strictEqual((yield* read()).get(seed.sourceAssignmentId)!.cancelAtPeriodEnd, false);
    const reversed = yield* db.all(app.synza_stripe_subscription.where({ id: alias.id }));
    assert.strictEqual(reversed[0]!.cancelAtPeriodEnd, false);
  }),
);

it.effect("inherits omitted resume status and propagates one coherent period pair", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedUpgradePurchase(db);
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* clearFutureAssignment(tx, app, {
          customerRowId: seed.customerRowId,
          sourceAssignmentId: seed.sourceAssignmentId,
          futureAssignmentId: seed.targetAssignmentId,
          now: new Date(sourceStartsAt),
        });
        yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
          planVersionId: seed.paidVersionId,
          requestedTransition: "resume",
          requestedPlanId: "paid",
        });
      }),
    );
    const transport = makeUpgradeTransport(seed);
    transport.subscription.cancel_at_period_end = false;
    transport.subscription.cancel_at = null;
    transport.subscription.items.data[0]!.current_period_start += 86400;
    Reflect.deleteProperty(transport.subscription, "status");
    yield* continuePaidPurchase(
      {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      },
      seed.operationId,
      purchaseDestinations,
    );
    const aliases = (yield* billingState(db)).stripeSubscriptions.filter(
      (row) => row.resultAssignmentId === seed.sourceAssignmentId && row.outcome === "accepted",
    );
    assert.lengthOf(aliases, 2);
    for (const alias of aliases) {
      assert.strictEqual(alias.status, "active");
      assert.strictEqual(alias.cancelAtPeriodEnd, false);
      assert.deepStrictEqual(alias.currentPeriodStartAt, new Date(sourceStartsAt + 86400000));
      assert.deepStrictEqual(alias.currentPeriodEndAt, new Date(boundary));
    }
    assert.isTrue(transport.requests.every((request) => request.method === "GET"));
  }),
);

it.effect.each(["facts", "membership"] as const)(
  "rejects prepared lifecycle evidence after competing alias $0 changes",
  (change) =>
    Effect.gen(function* () {
      const { db, seed, alias, prepare } = yield* seedAliases();
      const accept = yield* prepare();
      yield* billingTransaction(db, (tx) =>
        change === "facts"
          ? tx.update(app.synza_stripe_subscription, alias.id, { cancelAtPeriodEnd: true })
          : tx.insert(app.synza_stripe_subscription, {
              customerId: seed.customerRowId,
              planVersionId: seed.paidVersionId,
              requestedTransition: "resume",
              outcome: "accepted",
              resultAssignmentId: seed.sourceAssignmentId,
              subscriptionId: seed.subscriptionId,
              recordedAt: new Date(sourceStartsAt),
              updatedAt: new Date(sourceStartsAt),
            }),
      );
      const before = yield* billingState(db);
      const error = yield* Effect.flip(billingTransaction(db, accept));
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
);

it.effect("rolls back observation fanout with the enclosing acceptance", () =>
  Effect.gen(function* () {
    const { db, prepare } = yield* seedAliases();
    const accept = yield* prepare();
    const before = yield* billingState(db);
    yield* Effect.flip(
      billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* accept(tx);
          return yield* Effect.fail(
            new SynzaError({ code: "CONFLICT", message: "reject acceptance" }),
          );
        }),
      ),
    );
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

it.effect("rejects conflicting item and price identity without partial lifecycle fanout", () =>
  Effect.gen(function* () {
    const { db, alias, prepare } = yield* seedAliases();
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_subscription, alias.id, {
        appliedSubscriptionItemId: "si_other",
        appliedPriceId: "price_other",
      }),
    );
    const accept = yield* prepare();
    const before = yield* billingState(db);
    const error = yield* Effect.flip(billingTransaction(db, accept));
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

it.effect("does not overwrite divergent status when a verified patch omits status", () =>
  Effect.gen(function* () {
    const { db, seed, alias } = yield* seedAliases();
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_subscription, alias.id, {
        status: "past_due",
      }),
    );
    const before = yield* billingState(db);
    const error = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        acceptAssignmentObservation(
          tx,
          app,
          {
            customerId: seed.customerRowId,
            assignmentId: seed.sourceAssignmentId,
            planVersionId: seed.paidVersionId,
            subscriptionId: seed.subscriptionId,
          },
          { cancelAtPeriodEnd: true, updatedAt: new Date(boundary) },
        ),
      ),
    );
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

it.effect("historical settlement preserves all current alias observations", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_subscription, {
        customerId: seed.customerRowId,
        planVersionId: seed.paidVersionId,
        requestedTransition: "resume",
        outcome: "accepted",
        resultAssignmentId: seed.sourceAssignmentId,
        subscriptionId: seed.subscriptionId,
        appliedSubscriptionItemId: seed.subscriptionItemId,
        appliedPriceId: seed.stripePriceId,
        cancelAtPeriodEnd: false,
        recordedAt: new Date(sourceStartsAt),
        updatedAt: new Date(sourceStartsAt),
      }),
    );
    yield* TestClock.setTime(boundary);
    const transport = makeInvoicePaidTransport(seed);
    const before = yield* billingState(db);
    const accept = yield* prepareSubscriptionReconciliation(
      {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      },
      {
        kind: "coverage",
        operationId: seed.sourceOperationId,
        invoiceId: seed.input.invoiceId,
      },
    );
    yield* billingTransaction(db, accept);
    const after = yield* billingState(db);
    assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
    assert.deepStrictEqual(
      after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.coverageEndsAt,
      new Date(renewalEndsAt),
    );
    assertRenewedAllowances(before, after, seed);
    assert.strictEqual(
      after.stripeInvoices.find((row) => row.invoiceId === seed.input.invoiceId)!.status,
      "paid",
    );
    assert.isTrue(transport.requests.every((request) => request.method === "GET"));
  }),
);

// @lat: [[storage#Jazz transaction acceptance]]
it.effect("old resume progress cannot clear a later external cancellation", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedUpgradePurchase(db);
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_subscription, seed.operationId, {
        requestedTransition: "resume",
        requestedPlanId: "paid",
        planVersionId: seed.paidVersionId,
      }),
    );
    const transport = makeUpgradeTransport(seed);
    let stopped = false;
    const interrupted: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.flatMap((result) =>
            Effect.gen(function* () {
              const [operation] = yield* db.all(
                app.synza_stripe_subscription.where({ id: seed.operationId }),
              );
              if (!stopped && operation?.clearancePhase === "cancellationCleared") {
                stopped = true;
                return yield* new JazzError({
                  operation: "serializableTransaction",
                  cause: "Lost verified clearance verdict.",
                });
              }
              return result;
            }),
          ),
        ),
    };
    const options = {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: transport.httpClient },
    };
    yield* Effect.flip(
      continuePaidPurchase({ ...options, db: interrupted }, seed.operationId, purchaseDestinations),
    );
    assert.isTrue(stopped);
    const [operation] = yield* db.all(
      app.synza_stripe_subscription.where({ id: seed.operationId }),
    );
    assert.isNull(operation!.pendingRequestId);
    transport.subscription.cancel_at_period_end = true;
    transport.subscription.cancel_at = boundary / 1000;
    const before = yield* billingState(db);
    const writes = transport.mutations.length;
    yield* Effect.flip(continuePaidPurchase(options, seed.operationId, purchaseDestinations));
    assert.deepStrictEqual(yield* billingState(db), before);
    assert.strictEqual(transport.mutations.length, writes);
  }),
);

// @lat: [[storage#Jazz transaction acceptance]]
it.effect("resumes after schedule release and cancellation clearance under one operation", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedUpgradePurchase(db);
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_subscription, seed.operationId, {
        planVersionId: seed.paidVersionId,
        requestedTransition: "resume",
        requestedPlanId: "paid",
      }),
    );
    const transport = makeUpgradeTransport(seed);
    transport.subscription.schedule = transport.schedule.id;
    const before = yield* billingState(db);
    const result = yield* continuePaidPurchase(
      {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      },
      seed.operationId,
      purchaseDestinations,
    );
    assert.strictEqual(result.result.status, "accepted");
    const after = yield* billingState(db);
    assert.strictEqual(
      after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
      "assigned",
    );
    assert.deepStrictEqual(
      after.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
      before.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
    );
    assert.deepStrictEqual(after.entitlements, before.entitlements);
    const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
    assert.strictEqual(operation.outcome, "accepted");
    assert.isNull(operation.pendingRequestId);
    assert.lengthOf(transport.upgrades, 0);
    assert.strictEqual(transport.schedule.status, "released");
    assert.isFalse(transport.subscription.cancel_at_period_end);
    assert.isNull(transport.subscription.cancel_at);
  }),
);

// @lat: [[storage#Jazz transaction acceptance]]
// Fail between clearance staging and its verdict. Provider transport and authority
// verdicts are doubles; state changes and rollback use native Jazz.
for (const transition of ["resume", "upgrade"] as const) {
  for (const verdict of ["rejected", "unknownAfterAcceptance", "serializationConflict"] as const) {
    it.effect(`${transition} preserves clearance identity after ${verdict}`, () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
              cancelAtPeriodEnd: true,
            });
            if (transition === "resume")
              yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                planVersionId: seed.paidVersionId,
                requestedTransition: "resume",
                requestedPlanId: "paid",
              });
          }),
        );
        const before = yield* billingState(db);
        const transport = makeUpgradeTransport(seed);
        let injected = false;
        const faulty: JazzDb = {
          ...db,
          serializableTransaction: (body) => {
            let clearanceStaged = false;
            return db
              .serializableTransaction((tx) =>
                Effect.gen(function* () {
                  const result = yield* body(tx);
                  const operations = yield* tx.all(
                    app.synza_stripe_subscription.where({
                      id: seed.operationId,
                    }),
                  );
                  const owners = yield* tx.all(
                    app.synza_stripe_subscription.where({
                      id: seed.sourceOperationId,
                    }),
                  );
                  const confirmed =
                    operations[0]?.clearancePhase === "cancellationCleared" &&
                    operations[0]?.pendingRequestId === null &&
                    owners[0]?.cancelAtPeriodEnd === false;
                  if (!injected && confirmed) {
                    injected = true;
                    clearanceStaged = true;
                    if (verdict === "rejected" || verdict === "serializationConflict")
                      return yield* new JazzWriteRejected({
                        transactionId: "rejected-clearance",
                        code:
                          verdict === "rejected" ? "permission_denied" : "serialization_conflict",
                        reason: "Injected rejection after clearance staging.",
                      });
                  }
                  return result;
                }),
              )
              .pipe(
                Effect.filterOrFail(
                  () => !clearanceStaged || verdict !== "unknownAfterAcceptance",
                  () =>
                    new JazzError({
                      operation: "serializableTransaction",
                      cause: "Injected lost clearance confirmation after acceptance.",
                    }),
                ),
              );
          },
        };
        const options = {
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const firstAttempt = yield* Effect.result(
          continuePaidPurchase({ ...options, db: faulty }, seed.operationId, purchaseDestinations),
        );
        assert.isTrue(
          injected,
          firstAttempt._tag === "Failure"
            ? `${firstAttempt.failure.code}: ${firstAttempt.failure.message}`
            : "No clearance failure.",
        );
        if (verdict === "serializationConflict") {
          assert.strictEqual(firstAttempt._tag, "Success");
          if (firstAttempt._tag === "Success") {
            assert.strictEqual(
              firstAttempt.success.result.status,
              transition === "resume" ? "accepted" : "interaction_required",
            );
            if (transition === "upgrade")
              assert.strictEqual(
                firstAttempt.success.result.invoice?.providerInvoiceId,
                transport.invoice.id,
              );
          }
          const state = yield* billingState(db);
          const operation = state.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
          assert.strictEqual(operation.requestKey, seed.requestKey);
          const clearance = operation.action;
          if (transition === "resume") {
            assert.strictEqual(operation.outcome, "accepted");
            assert.isUndefined(clearance);
          } else {
            assert.strictEqual(clearance!.observedResourceId, transport.invoice.id);
            assert.strictEqual(clearance!.step, "upgrade");
          }
          assert.strictEqual(
            state.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.phase,
            "ended",
          );
          assert.strictEqual(
            state.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId)!
              .cancelAtPeriodEnd,
            false,
          );
          const writes = transport.requests.filter(
            (request) =>
              request.method !== "GET" && request.body.get("cancel_at_period_end") === "false",
          );
          assert.lengthOf(writes, 1, "A database conflict must not repeat provider clearance.");
          if (transition === "upgrade")
            assert.notStrictEqual(writes[0]!.idempotencyKey, clearance!.requestId);
          if (transition === "resume") {
            const aliases = state.stripeSubscriptions.filter(
              (row) =>
                row.outcome === "accepted" && row.resultAssignmentId === seed.sourceAssignmentId,
            );
            assert.lengthOf(aliases, 2);
            for (const alias of aliases) {
              assert.strictEqual(alias.status, "active");
              assert.strictEqual(alias.cancelAtPeriodEnd, false);
            }
            assert.lengthOf(
              transport.requests.filter((request) => request.method !== "GET"),
              1,
            );
          }
          return;
        }
        assert.strictEqual(firstAttempt._tag, "Failure");
        if (firstAttempt._tag === "Failure")
          assert.strictEqual(
            firstAttempt.failure.code,
            verdict === "rejected" ? "INTERNAL_ERROR" : "OUTCOME_UNKNOWN",
          );
        const interrupted = yield* billingState(db);
        const operation = interrupted.stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        assert.strictEqual(operation.outcome, "unresolved");
        if (verdict === "rejected") assert.strictEqual(operation.action?.step, "clearCancellation");
        else {
          assert.isNull(operation.pendingRequestId);
          assert.strictEqual(operation.clearancePhase, "cancellationCleared");
        }
        if (verdict === "rejected") {
          assert.deepStrictEqual(interrupted.subscriptions, before.subscriptions);
          assert.deepStrictEqual(
            interrupted.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId),
            before.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId),
          );
        } else {
          assert.strictEqual(
            interrupted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.phase,
            "ended",
          );
          assert.strictEqual(
            interrupted.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId)!
              .cancelAtPeriodEnd,
            false,
          );
        }
        const writes = () => transport.requests.filter((request) => request.method !== "GET");
        assert.lengthOf(writes(), 1, "No dependent mutation may follow an unconfirmed clearance.");
        assert.strictEqual(writes()[0]!.body.get("cancel_at_period_end"), "false");
        const completed = yield* continuePaidPurchase(
          { ...options, db },
          seed.operationId,
          purchaseDestinations,
        );
        assert.strictEqual(
          completed.result.status,
          transition === "resume" ? "accepted" : "interaction_required",
        );
        if (transition === "upgrade")
          assert.strictEqual(completed.result.invoice?.providerInvoiceId, transport.invoice.id);
        const accepted = yield* billingState(db);
        const replayed = accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(replayed.requestKey, seed.requestKey);
        const clearance = replayed.action;
        if (transition === "resume") {
          assert.strictEqual(replayed.outcome, "accepted");
          assert.isUndefined(clearance);
        } else {
          assert.strictEqual(clearance!.observedResourceId, transport.invoice.id);
          assert.strictEqual(clearance!.step, "upgrade");
        }
        assert.lengthOf(
          writes().filter((request) => request.body.get("cancel_at_period_end") === "false"),
          1,
          "Reentry must not send another cancellation-clearance request.",
        );
      }),
    );
  }
}

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
it.effect.each(["accepted", "staleSource"] as const)(
  "direct scheduled-Free reconciliation uses the paid source observations: %s",
  (mode) =>
    Effect.gen(function* () {
      const { db, seed, alias } = yield* seedAliases();
      yield* TestClock.setTime(boundary);
      const transport = makeScheduledFreeTransport(seed);
      transport.subscription.status = "canceled";
      transport.subscription.ended_at = boundary / 1000;
      const accept = yield* prepareSubscriptionReconciliation(
        {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        },
        { kind: "scheduled", operationId: seed.operationId },
      );
      if (mode === "staleSource") {
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_stripe_subscription, alias.id, { cancelAtPeriodEnd: true }),
        );
        const before = yield* billingState(db);
        const error = yield* Effect.flip(billingTransaction(db, accept));
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "CONFLICT");
        assert.deepStrictEqual(yield* billingState(db), before);
      } else {
        yield* billingTransaction(db, accept);
        const state = yield* billingState(db);
        assert.strictEqual(
          state.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.phase,
          "assigned",
        );
        for (const id of [seed.sourceOperationId, alias.id]) {
          const observed = state.stripeSubscriptions.find((row) => row.id === id)!;
          assert.strictEqual(observed.status, "canceled");
          assert.strictEqual(observed.cancelAtPeriodEnd, true);
        }
        const target = state.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.isNull(target.subscriptionId);
      }
      assert.strictEqual(transport.mutations, 0);
    }),
);
