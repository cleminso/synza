import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction } from "synza/effect";
import { SynzaError } from "synza/error";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { retireAcceptedAction } from "#subscription/acceptedRequestEvidence.ts";
import { clearPurchaseAction } from "#subscription/purchaseAction.model.ts";
import { readUpgradeNotificationBinding } from "#subscription/upgradeNotificationBinding.ts";

import { openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { seedUpgradePurchase } from "../fixtures/upgradePurchase.fixture.ts";

const seedNativeUpgrade = Effect.fnUntraced(function* (
  outcome: "accepted" | "terminalUnpaid" | "unresolved" = "accepted",
) {
  const db = yield* openWebhookStore();
  const seed = yield* seedUpgradePurchase(db);
  const request = {
    requestId: crypto.randomUUID(),
    step: "upgrade",
    outcome: "verifiedResult",
    accountId: "acct_local",
    livemode: false,
    observedResourceId: "in_original_upgrade",
    method: "POST",
    route: `/v1/subscriptions/${seed.subscriptionId}`,
    apiVersion: stripeApiVersion,
    firstAttemptAt: new Date(0).toISOString(),
    parameters: { payment_behavior: "pending_if_incomplete" },
  } as const;
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* tx.update(app.synza_stripe_subscription, seed.futureOperationId, {
        accountId: request.accountId,
        livemode: request.livemode,
        sourceCancellationRequestId: seed.requestId,
      });
      yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
        outcome,
        accountId: request.accountId,
        livemode: request.livemode,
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
  it.effect.each(["accepted", "terminalUnpaid"] as const)(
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
        tx.update(app.synza_stripe_subscription, seed.operationId, {
          pendingRequestId: request.requestId,
          pendingActionKind: "upgrade",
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
    pendingSenderFinishedAt: new Date(1000),
    outcome: "accepted" as const,
  };

  it("retires the stopped action after accepted business completion", () => {
    assert.deepStrictEqual(retireAcceptedAction(operation), clearPurchaseAction);
  });

  it.each(["unresolved", "confirmedFailure"] as const)("preserves %s action inputs", (outcome) => {
    assert.deepStrictEqual(retireAcceptedAction({ ...operation, outcome }), {});
  });

  it("preserves an active SDK sender even after a verified result", () => {
    assert.deepStrictEqual(
      retireAcceptedAction({ ...operation, pendingSenderFinishedAt: null }),
      {},
    );
  });
});
