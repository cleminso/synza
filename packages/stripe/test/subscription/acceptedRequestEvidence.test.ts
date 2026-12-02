import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction } from "synza/effect";
import { SynzaError } from "synza/error";

import {
  retireAcceptedAction,
  clearPurchaseAction,
  clearanceReached,
} from "#subscription/purchase.storage.ts";
import { readUpgradeNotificationBinding } from "#subscription/upgradeNotificationBinding.ts";

import { openWebhookStore, updateStripePurchase } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { seedUpgradePurchase } from "../fixtures/upgradePurchase.fixture.ts";

const seedNativeUpgrade = Effect.fnUntraced(function* (
  outcome: "accepted" | "closedWithoutActivation" | "unresolved" = "accepted",
) {
  const db = yield* openWebhookStore();
  const seed = yield* seedUpgradePurchase(db);
  const request = {
    requestId: crypto.randomUUID(),
    accountId: "acct_local",
    livemode: false,
    observedResourceId: "in_original_upgrade",
  } as const;
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* updateStripePurchase(tx, seed.futureOperationId, {
        sourceCancellationRequestId: seed.requestId,
      });
      yield* tx.update(app.synza_purchases, seed.operationId, { outcome });
      yield* updateStripePurchase(tx, seed.operationId, {
        upgradeRequestId: request.requestId,
        upgradeInvoiceId: request.observedResourceId,
        ...clearPurchaseAction,
      });
    }),
  );
  const input: Parameters<typeof readUpgradeNotificationBinding>[2] = {
    stripeCustomerId: seed.stripeCustomerId,
    subscriptionId: seed.subscriptionId,
    accountId: request.accountId,
    livemode: request.livemode,
    type: "customer.subscription.updated",
    invoiceId: null,
    requestKey: request.requestId,
    operationId: seed.operationId,
    planVersionId: seed.targetVersionId,
    metadataRequestId: request.requestId,
  };
  return { db, seed, request, input };
});

// @lat: [[stripeExecution#Completion and recovery]]
describe("accepted upgrade correlation", () => {
  it.effect.each(["accepted", "closedWithoutActivation"] as const)(
    "binds %s from native original request evidence without JSON",
    (outcome) =>
      Effect.gen(function* () {
        const { db, seed, request, input } = yield* seedNativeUpgrade(outcome);
        const binding = yield* billingTransaction(db, (tx) =>
          readUpgradeNotificationBinding(
            tx,
            { tables: app },
            {
              ...input,
              type: "invoice.paid",
              invoiceId: request.observedResourceId,
            },
          ),
        );
        assert.strictEqual(binding?.operation.id, seed.operationId);
        assert.strictEqual(binding?.operation.upgradeRequestId, request.requestId);
        assert.strictEqual(binding?.operation.upgradeInvoiceId, "in_original_upgrade");
        assert.isUndefined(binding?.request);
      }),
  );

  it.effect.each([
    { name: "wrong invoice", patch: { invoiceId: "in_unrelated" } },
    { name: "wrong account", patch: { accountId: "acct_unrelated" } },
    { name: "wrong mode", patch: { livemode: true } },
    { name: "wrong Subscription", patch: { subscriptionId: "sub_unrelated" } },
    { name: "wrong Customer", patch: { stripeCustomerId: "cus_unrelated" } },
    {
      name: "wrong operation",
      patch: { operationId: "8c619fd8-ad9f-47bc-881c-127b841f1767", requestKey: null },
    },
    {
      name: "wrong version",
      patch: { planVersionId: "8c619fd8-ad9f-47bc-881c-127b841f1767", requestKey: null },
    },
  ])("rejects compact correlation with $name", ({ patch }) =>
    Effect.gen(function* () {
      const { db, input } = yield* seedNativeUpgrade();
      const error = yield* Effect.flip(
        billingTransaction(db, (tx) =>
          readUpgradeNotificationBinding(tx, { tables: app }, { ...input, ...patch }),
        ),
      );
      if (!(error instanceof SynzaError)) throw error;
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    }),
  );

  it.effect("rejects incomplete native action evidence", () =>
    Effect.gen(function* () {
      const { db, seed, request, input } = yield* seedNativeUpgrade();
      yield* billingTransaction(db, (tx) =>
        updateStripePurchase(tx, seed.operationId, {
          pendingRequestId: request.requestId,
          pendingKind: "upgrade",
          pendingProrationSecond: 1,
        }),
      );
      const error = yield* Effect.flip(
        billingTransaction(db, (tx) => readUpgradeNotificationBinding(tx, { tables: app }, input)),
      );
      if (!(error instanceof SynzaError)) throw error;
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    }),
  );

  it.effect("rejects an unresolved operation without original execution context", () =>
    Effect.gen(function* () {
      const { db, input } = yield* seedNativeUpgrade("unresolved");
      const error = yield* Effect.flip(
        billingTransaction(db, (tx) => readUpgradeNotificationBinding(tx, { tables: app }, input)),
      );
      if (!(error instanceof SynzaError)) throw error;
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    }),
  );
});

describe("accepted request compaction", () => {
  // @lat: [[stripeExecution#Customer removal coordination]]
  it("does not treat removal proof as paid clearance", () => {
    for (const phase of ["scheduleReleased", "cancellationCleared", "cardCollectionConfigured"] as const)
      assert.isFalse(clearanceReached({ clearancePhase: "removalBeforeCheckout" }, phase));
  });

  const operation = {
    accountId: "acct_local",
    livemode: false,
    upgradeRequestId: "8a96b8d6-41f4-4bd8-8cbb-8ab025a3b5e8",
    upgradeInvoiceId: "in_original_upgrade",
    originalScheduleId: null,
    scheduleCreateRequestId: null,
    scheduleUpdateRequestId: null,
    sourceCancellationRequestId: null,
    sourceSubscriptionId: "sub_original",
    pendingRequestId: "8a96b8d6-41f4-4bd8-8cbb-8ab025a3b5e8",
    pendingSenderRevision: crypto.randomUUID(),
    outcome: "accepted" as const,
  };

  it.each(["unresolved", "confirmedFailure"] as const)("preserves %s action inputs", (outcome) => {
    assert.deepStrictEqual(retireAcceptedAction({ ...operation, outcome }), {});
  });

  it("preserves an active SDK sender even after a verified result", () => {
    assert.deepStrictEqual(retireAcceptedAction({ ...operation, pendingSenderRevision: null }), {});
  });
});
