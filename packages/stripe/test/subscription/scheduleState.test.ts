import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { billingTransaction } from "synza/effect";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { continuePaidTransition } from "#subscription/paidTransition.provider.ts";
import { makePaidTransitionStore } from "#subscription/paidTransition.storage.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { renewalEndsAt } from "../fixtures/invoicePaid.fixture.ts";
import { boundary, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import { makeUpgradeTransport, seedUpgradePurchase } from "../fixtures/upgradePurchase.fixture.ts";

// @lat: [[stripeExecution#Completion and recovery]]
// Native Jazz checks sender fencing. The SDK transport supplies provider state.
describe("owned schedule state recovery", () => {
  it.effect.each([
    "matching",
    "active sender",
    "changed sender",
    "wrong boundary",
    "wrong price",
    "wrong collection",
  ] as const)(
    "accepts changed metadata only after owned schedule state and sender safety verification: %s",
    (scenario) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const scheduleId = "sub_sched_owned";
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_stripe_subscription, seed.operationId, {
            preparedSourceOperationId: seed.sourceOperationId,
            preparedSourceItemId: seed.subscriptionItemId,
            preparedSourcePriceId: seed.stripePriceId,
            preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
            preparedSourcePeriodEndsAt: new Date(boundary),
            preparedSourceBillingCycleAnchorAt: new Date(sourceStartsAt),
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
        const prepared = yield* store.prepare({
          kind: "updateSchedule",
          scheduleId,
          priceId: "price_higher",
          sourcePhase: () => ({
            start_date: sourceStartsAt / 1000,
            end_date: boundary / 1000,
            items: [{ price: seed.stripePriceId, quantity: 1 }],
            metadata: {},
            proration_behavior: "none",
          }),
        });
        const restored = yield* store.prepare({
          kind: "updateSchedule",
          scheduleId,
          priceId: "price_changed",
          sourcePhase: () => {
            throw new Error("Reentry must not capture another source phase.");
          },
        });
        assert.isFalse(restored.send);
        assert.deepStrictEqual(restored.request, prepared.request);
        if (scenario !== "active sender") yield* store.finish(prepared.request);
        const parameters = prepared.request.parameters!;
        const phases = parameters.phases as Array<Record<string, unknown>>;
        const schedule = {
          id: scheduleId,
          status: "active",
          customer: seed.stripeCustomerId,
          subscription: seed.subscriptionId,
          livemode: false,
          metadata: {
            synza_request_id: "later-metadata",
          },
          end_behavior: "release",
          current_phase: { start_date: sourceStartsAt / 1000, end_date: boundary / 1000 },
          phases: phases.map((phase, index) => ({
            ...phase,
            metadata: {},
            collection_method:
              index === 1 && scenario === "wrong collection"
                ? "send_invoice"
                : "charge_automatically",
            end_date:
              index === 0
                ? boundary / 1000
                : renewalEndsAt / 1000 + (scenario === "wrong boundary" ? 1 : 0),
            ...(index === 1 && scenario === "wrong price"
              ? { items: [{ price: "price_unrelated", quantity: 1 }] }
              : {}),
          })),
        };
        const transport = makeUpgradeTransport(seed);
        transport.subscription.schedule = scheduleId;
        transport.subscription.cancel_at_period_end = false;
        transport.subscription.cancel_at = null;
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        let reads = 0;
        let mutations = 0;
        const httpClient: Stripe.HttpClient = {
          ...transport.httpClient,
          makeRequest: async (...args) => {
            const url = new URL(args[2], "https://stripe.invalid");
            if (args[3] === "GET" && url.pathname.startsWith("/v1/subscriptions")) reads++;
            if (!url.pathname.startsWith("/v1/subscription_schedules"))
              return transport.httpClient.makeRequest(...args);
            if (args[3] !== "GET") {
              mutations++;
              throw new Error("Forbidden schedule mutation.");
            }
            reads++;
            if (scenario === "changed sender")
              await run(
                billingTransaction(db, (tx) =>
                  Effect.gen(function* () {
                    yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                      pendingSenderFinishedAt: new Date(sourceStartsAt),
                    });
                  }),
                ),
              );
            return {
              getStatusCode: () => 200,
              getHeaders: () => ({}),
              getRawResponse: () => schedule,
              toJSON: async () => schedule,
              toStream: () => {
                throw new Error("Unexpected stream.");
              },
            };
          },
        };
        const stripe = yield* makeStripeClient("unused-local-key", { httpClient });
        const before = yield* billingState(db);
        const result = yield* Effect.result(
          continuePaidTransition(
            { stripe, apiKey: "unused-local-key", stripeConfig: { httpClient }, store },
            {
              kind: "schedule",
              operationId: seed.operationId,
              planVersionId: seed.targetVersionId,
              accountId: "acct_local",
              livemode: false,
              stripeCustomerId: seed.stripeCustomerId,
              sourceSubscriptionId: seed.subscriptionId,
              sourceItemId: seed.subscriptionItemId,
              sourcePriceId: seed.stripePriceId,
              boundary: boundary / 1000,
              targetPriceId: "price_higher",
              targetInterval: "month",
            },
          ),
        );
        assert.strictEqual(result._tag, scenario === "matching" ? "Success" : "Failure");
        assert.strictEqual(mutations, 0);
        if (scenario === "active sender") assert.strictEqual(reads, 0);
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(operation.pendingOutcome, scenario === "matching" ? null : "unresolved");
        if (scenario === "matching")
          assert.strictEqual(operation.scheduleUpdateRequestId, prepared.request.requestId);
      }),
  );
});
