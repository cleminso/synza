import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { makePaidTransitionStore } from "#subscription/paidTransition.storage.ts";
import { clearPurchaseAction } from "#subscription/purchase.storage.ts";

import {
  billingState,
  openWebhookStore,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { seedScheduledFree } from "../fixtures/scheduledFree.fixture.ts";

describe("native purchase action", () => {
  it.effect.each(["cancelAtPeriodEnd", "clearCancellation"] as const)(
    "rebuilds %s from native intent and preserves the original sender",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_purchases, seed.operationId, { outcome: "unresolved" });
            yield* updateStripePurchase(tx, seed.operationId, {
              sourceCancellationRequestId: null,
              ...clearPurchaseAction,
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
        const beforePreparation = yield* billingState(db);
        const foreignPreparation = yield* Effect.result(
          store.prepare({ kind, targetResourceId: "sub_foreign" }),
        );
        assert.strictEqual(foreignPreparation._tag, "Failure");
        assert.deepStrictEqual(yield* billingState(db), beforePreparation);
        const prepared = yield* store.prepare({ kind, targetResourceId: seed.subscriptionId });
        assert.isTrue(prepared.send);
        assert.deepStrictEqual(prepared.request.parameters, {
          cancel_at_period_end: kind === "cancelAtPeriodEnd",
          metadata: {
            synza_operation_id: seed.operationId,
            synza_plan_version_id: seed.freeVersionId,
            synza_request_id: prepared.request.requestId,
            synza_transition_step: kind,
          },
        });
        const restored = yield* store.prepare({ kind, targetResourceId: seed.subscriptionId });
        assert.isFalse(restored.send);
        assert.deepStrictEqual(restored.request, prepared.request);
        const before = yield* billingState(db);
        const foreign = yield* Effect.result(
          store.prepare({ kind, targetResourceId: "sub_foreign" }),
        );
        assert.strictEqual(foreign._tag, "Failure");
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );
});
