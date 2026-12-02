import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import Stripe from "stripe";

import { billingTransaction } from "synza/effect";

import { continuePaidTransition } from "#subscription/paidTransition.provider.ts";
import { makePaidTransitionStore } from "#subscription/paidTransition.storage.ts";
import { clearPurchaseAction } from "#subscription/purchase.storage.ts";

import {
  billingState,
  openWebhookStore,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { seedCheckoutCompleted } from "../fixtures/checkoutCompleted.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  boundary,
  makeScheduledFreeTransport,
  scheduledAt,
  seedScheduledFree,
} from "../fixtures/scheduledFree.fixture.ts";

// @lat: [[stripeExecution#Subscription change coordination]]
// Native Jazz checks acceptance; the transport supplies only provider observations.
describe("paid transition sender ownership", () => {
  it.effect.each(["accepted", "closedWithoutActivation", "scheduled"] as const)(
    "retires a late stopped sender body only after %s business completion",
    (outcome) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const requestId = crypto.randomUUID();
        const request = {
          requestId,
          step: "cancelAtPeriodEnd" as const,
          method: "POST" as const,
          route: `/v1/subscriptions/${seed.subscriptionId}`,
          targetResourceId: seed.subscriptionId,
          observedResourceId: seed.subscriptionId,
          accountId: "acct_local",
          livemode: false,
          firstAttemptAt: new Date(scheduledAt),
          senderRevision: null,
          parameters: {
            cancel_at_period_end: true,
            metadata: {
              synza_operation_id: seed.operationId,
              synza_plan_version_id: seed.freeVersionId,
              synza_request_id: requestId,
              synza_transition_step: "cancelAtPeriodEnd",
            },
          },
        };
        yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_purchases, seed.operationId, { outcome });
            yield* updateStripePurchase(tx, seed.operationId, {
              sourceCancellationRequestId: requestId,
              pendingRequestId: request.requestId,
              pendingFirstAttemptAt: request.firstAttemptAt,
              pendingSenderRevision: null,
              pendingKind: "cancelAtPeriodEnd",
            });
          }),
        );
        const store = makePaidTransitionStore({
          db,
          tables: app,
          operationId: seed.operationId,
          accountId: "acct_local",
          livemode: false,
          acceptClearance: () => Effect.void,
        });
        yield* store.finish(request);
        const state = yield* billingState(db);
        const retained = state.stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!.pendingRequestId;
        assert.isNull(retained);
        const operation = state.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(operation.sourceCancellationRequestId, requestId);
        assert.strictEqual(operation.sourceSubscriptionId, seed.subscriptionId);
        assert.strictEqual(operation.accountId, request.accountId);
        assert.strictEqual(operation.livemode, request.livemode);
      }),
  );

  it.effect("allows retained Checkout creation without a paid step", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCheckoutCompleted(db);
      const request = {
        requestId: crypto.randomUUID(),
        method: "POST",
        route: "/v1/checkout/sessions",
        accountId: "acct_local",
        livemode: false,
        firstAttemptAt: new Date(scheduledAt),
        parameters: { mode: "subscription", client_reference_id: seed.operationId },
      };
      yield* billingTransaction(db, (tx) =>
        updateStripePurchase(tx, seed.operationId, {
          sourceCancellationRequestId: null,
          pendingRequestId: request.requestId,
          pendingFirstAttemptAt: request.firstAttemptAt,
          pendingSenderRevision: null,
          pendingKind: "checkout",
          pendingSuccessUrl: "https://example.test/success",
          pendingCancelUrl: "https://example.test/cancel",
        }),
      );
      const store = makePaidTransitionStore({
        db,
        tables: app,
        operationId: seed.operationId,
        accountId: "acct_local",
        livemode: false,
        acceptClearance: () => Effect.void,
      });
      const before = yield* billingState(db);
      const restored = (yield* store.read()).request;
      assert.strictEqual(restored?.requestId, request.requestId);
      assert.isUndefined(restored?.step);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect.each(["missingStep", "differentRetainedStep"] as const)(
    "rejects %s before new paid request admission",
    (scenario) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const requestId = crypto.randomUUID();
        yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_purchases, seed.operationId, { outcome: "unresolved" });
            yield* updateStripePurchase(tx, seed.operationId, {
              sourceCancellationRequestId: requestId,
              pendingRequestId: requestId,
              pendingKind: scenario === "missingStep" ? null : "cancelAtPeriodEnd",
              pendingFirstAttemptAt: new Date(scheduledAt),
              pendingSenderRevision: crypto.randomUUID(),
            });
          }),
        );
        const store = makePaidTransitionStore({
          db,
          tables: app,
          operationId: seed.operationId,
          accountId: "acct_local",
          livemode: false,
          acceptClearance: () => Effect.void,
        });
        const before = yield* billingState(db);
        if (scenario === "differentRetainedStep") {
          const restored = (yield* store.read()).request;
          assert.strictEqual(restored?.step, "cancelAtPeriodEnd");
          assert.strictEqual(restored?.targetResourceId, seed.subscriptionId);
        }
        const preparation = yield* Effect.flip(
          store.prepare({
            kind: "clearCancellation",
            targetResourceId: seed.subscriptionId,
          }),
        );
        assert.strictEqual(preparation.code, "OUTCOME_UNKNOWN");
        if (scenario === "differentRetainedStep")
          assert.strictEqual(
            preparation.message,
            "An earlier provider action requires reconciliation.",
          );
        assert.deepStrictEqual(yield* billingState(db), before);
        const transport = makeScheduledFreeTransport(seed);
        Object.assign(transport.subscription, {
          items: { data: [transport.item], has_more: false },
        });
        const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
        const result = yield* Effect.flip(
          continuePaidTransition(
            { stripe, apiKey: "unused-local-key", store },
            {
              kind: "resume",
              operationId: seed.operationId,
              planVersionId: seed.freeVersionId,
              accountId: "acct_local",
              livemode: false,
              stripeCustomerId: seed.stripeCustomerId,
              sourceSubscriptionId: seed.subscriptionId,
              sourceItemId: seed.subscriptionItemId,
              sourcePriceId: seed.stripePriceId,
              boundary: boundary / 1000,
            },
          ),
        );
        assert.strictEqual(result.code, "OUTCOME_UNKNOWN");
        if (scenario === "differentRetainedStep")
          assert.strictEqual(result.message, "An active action blocks clearance progress.");
        if (scenario === "missingStep") assert.isEmpty(transport.requests);
        assert(transport.requests.every((request) => request.method === "GET"));
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  const prepareClearance = Effect.fnUntraced(function* (senderStopped: boolean) {
    const db = yield* openWebhookStore();
    const seed = yield* seedScheduledFree(db);
    const requestId = crypto.randomUUID();
    const metadata = {
      synza_operation_id: seed.operationId,
      synza_plan_version_id: seed.freeVersionId,
      synza_request_id: requestId,
      synza_transition_step: "clearCancellation",
    };
    const request = {
      requestId,
      step: "clearCancellation" as const,
      method: "POST" as const,
      route: `/v1/subscriptions/${seed.subscriptionId}`,
      targetResourceId: seed.subscriptionId,
      accountId: "acct_local",
      livemode: false,
      firstAttemptAt: new Date(scheduledAt),
      observedResourceId: undefined,
      parameters: { cancel_at_period_end: false, metadata },
      senderRevision: senderStopped ? crypto.randomUUID() : null,
    };
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* tx.update(app.synza_purchases, seed.operationId, { outcome: "unresolved" });
        yield* updateStripePurchase(tx, seed.operationId, {
          sourceCancellationRequestId: null,
          pendingRequestId: request.requestId,
          pendingFirstAttemptAt: request.firstAttemptAt,
          pendingSenderRevision: request.senderRevision,
          pendingKind: "clearCancellation",
        });
      }),
    );
    const store = makePaidTransitionStore({
      db,
      tables: app,
      operationId: seed.operationId,
      accountId: "acct_local",
      livemode: false,
      acceptClearance: () => Effect.void,
    });
    return { db, seed, metadata, request, store };
  });

  it.effect.each([
    {
      scenario: "acceptedLateFinish",
      outcome: "accepted",
      retainVerified: true,
      expectedResult: "Success",
    },
    {
      scenario: "prunedFinish",
      outcome: "accepted",
      retainVerified: false,
      expectedResult: "Success",
    },
    {
      scenario: "unresolvedPrunedFinish",
      outcome: "unresolved",
      retainVerified: false,
      expectedResult: "Failure",
    },
    {
      scenario: "foreignPrunedFinish",
      outcome: "accepted",
      retainVerified: false,
      expectedResult: "Failure",
    },
    {
      scenario: "wrongOperationPrunedFinish",
      outcome: "accepted",
      retainVerified: false,
      expectedResult: "Failure",
    },
  ] as const)(
    "finishes original cancellation clearance with $scenario sender evidence",
    ({ scenario, outcome, retainVerified, expectedResult }) =>
      Effect.gen(function* () {
        const { db, seed, metadata, request, store } = yield* prepareClearance(false);
        yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_purchases, seed.operationId, { outcome });
            yield* updateStripePurchase(tx, seed.operationId, {
              ...(retainVerified ? {} : clearPurchaseAction),
            });
          }),
        );
        const beforeFinish = yield* billingState(db);
        const finished = yield* Effect.result(
          store.finish({
            ...request,
            ...(scenario === "foreignPrunedFinish" ? { accountId: "acct_other" } : {}),
            ...(scenario === "wrongOperationPrunedFinish"
              ? {
                  parameters: {
                    ...request.parameters,
                    metadata: { ...metadata, synza_operation_id: "other-operation" },
                  },
                }
              : {}),
          }),
        );
        assert.strictEqual(finished._tag, expectedResult);
        const state = yield* billingState(db);
        const retained = state.stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!.pendingRequestId;
        assert.isNull(retained);
        if (!retainVerified) assert.deepStrictEqual(state, beforeFinish);
      }),
  );

  it.effect.each([
    {
      scenario: "running",
      outcome: "unresolved",
      senderStopped: false,
      expectedResult: "Failure",
      expectNoReads: true,
    },
    {
      scenario: "retryClaimed",
      outcome: "unresolved",
      senderStopped: true,
      expectedResult: "Failure",
      expectNoReads: false,
    },
    {
      scenario: "identityChanged",
      outcome: "unresolved",
      senderStopped: true,
      expectedResult: "Failure",
      expectNoReads: false,
    },
    {
      scenario: "stopped",
      outcome: "unresolved",
      senderStopped: true,
      expectedResult: "Success",
      expectNoReads: false,
    },
    {
      scenario: "metadata",
      outcome: "unresolved",
      senderStopped: false,
      expectedResult: "Failure",
      expectNoReads: true,
    },
  ] as const)(
    "checks original cancellation clearance with $scenario sender evidence",
    ({ scenario, senderStopped, expectedResult, expectNoReads }) =>
      Effect.gen(function* () {
        const { db, seed, metadata, request, store } = yield* prepareClearance(senderStopped);
        const transport = makeScheduledFreeTransport(seed);
        Object.assign(transport.subscription, {
          items: { data: [transport.item], has_more: false },
        });
        transport.subscription.cancel_at_period_end = false;
        transport.subscription.cancel_at = null;
        transport.subscription.metadata = scenario === "metadata" ? metadata : {};
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        let claimed = false;
        let successorAction: unknown;
        transport.beforeSubscriptionRead = async () => {
          if (claimed) return;
          claimed = true;
          if (scenario === "retryClaimed") {
            assert.isDefined(await run(store.claimRetry(request)));
          }
          if (scenario === "identityChanged") {
            await run(
              billingTransaction(db, (tx) =>
                updateStripePurchase(tx, seed.operationId, {
                  pendingRequestId: crypto.randomUUID(),
                }),
              ),
            );
            successorAction = (await run(billingState(db))).stripeSubscriptions.find(
              (row) => row.id === seed.operationId,
            );
          }
        };
        const { httpClient } = transport;
        const stripe = new Stripe("unused-local-key", { httpClient });
        const result = yield* Effect.result(
          continuePaidTransition(
            { stripe, apiKey: "unused-local-key", store, stripeConfig: { httpClient } },
            {
              kind: "resume",
              operationId: seed.operationId,
              planVersionId: seed.freeVersionId,
              accountId: "acct_local",
              livemode: false,
              stripeCustomerId: seed.stripeCustomerId,
              sourceSubscriptionId: seed.subscriptionId,
              sourceItemId: seed.subscriptionItemId,
              sourcePriceId: seed.stripePriceId,
              boundary: boundary / 1000,
            },
          ),
        );
        const state = yield* billingState(db);
        const retained = state.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(result._tag, expectedResult);
        if (expectedResult === "Failure") {
          assert.strictEqual(retained.pendingKind, "clearCancellation");
          if (scenario === "retryClaimed") assert.isNull(retained.pendingSenderRevision);
          else if (scenario === "identityChanged")
            assert.deepStrictEqual(retained, successorAction);
          else assert.strictEqual(retained.pendingRequestId, request.requestId);
        } else {
          assert.isNull(retained.pendingRequestId);
        }
        if (expectNoReads) assert.isEmpty(transport.requests);
        assert(transport.requests.every((entry) => entry.method === "GET"));
      }),
  );
});
