import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "synza/effect";

import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { consumeInvoicePaid } from "#webhook/consumeInvoicePaid.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  assertRenewedAllowances,
  makeInvoicePaidTransport,
  renewalEndsAt,
} from "../fixtures/invoicePaid.fixture.ts";
import { boundary, scheduledAt } from "../fixtures/scheduledFree.fixture.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

// @lat: [[subscriptions#Immediate upgrade charges]]
// Native Jazz acceptance with Stripe HTTP doubles; no live provider or signature checks.
describe("source renewal after an unpaid upgrade", () => {
  // @lat: [[subscriptions#External changes]]
  it.effect("ends the source atomically when deletion retains the unpaid upgrade metadata", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        approvedReturnOrigins: ["https://example.test"],
        stripeConfig: { httpClient: transport.httpClient },
      };
      yield* subscribe(options, {
        customerId: seed.customerId,
        planId: "higher",
        requestKey: seed.requestKey,
        successUrl: "https://example.test/success",
        cancelUrl: "https://example.test/cancel",
      });
      transport.invoice.status = "void";
      transport.invoice.status_transitions.voided_at = scheduledAt / 1000 + 1;
      transport.payment.status = "canceled";
      transport.subscription.pending_update = null;
      yield* TestClock.setTime(scheduledAt + 2000);
      const upgradeReceipt = yield* receiveWebhookEvent(options, upgradeInput(seed, transport));
      const upgradeClaim = (yield* claimWebhookEvent(options, upgradeReceipt))!;
      yield* consumeUpgradeNotification(options, upgradeClaim);
      const closed = yield* billingState(db);
      const closedUpgrade = closed.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.strictEqual(closedUpgrade.outcome, "terminalUnpaid");
      assert.isNull(closedUpgrade.resultAssignmentId);

      const endedAt = scheduledAt + 3000;
      assert.isBelow(endedAt, boundary);
      transport.subscription.status = "canceled";
      transport.subscription.ended_at = endedAt / 1000;
      assert.strictEqual(transport.subscription.metadata.synza_operation_id, seed.operationId);
      assert.strictEqual(
        transport.subscription.metadata.synza_plan_version_id,
        seed.targetVersionId,
      );
      assert.strictEqual(transport.subscription.items.data[0]!.price.id, seed.stripePriceId);
      assert.strictEqual(transport.subscription.items.data[0]!.price.unit_amount, 2000);
      yield* TestClock.setTime(endedAt + 1000);
      const input = {
        kind: "lifecycle",
        apiVersion: seed.input.apiVersion,
        accountId: seed.input.accountId,
        livemode: seed.input.livemode,
        stripeCustomerId: seed.input.stripeCustomerId,
        subscriptionId: seed.input.subscriptionId,
        eventId: "evt_source_deleted_after_unpaid_upgrade",
        type: "customer.subscription.deleted",
        operationId: seed.operationId,
        planVersionId: seed.targetVersionId,
      } satisfies WebhookProcessingInput;
      const receipt = yield* receiveWebhookEvent(options, input);
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      let injected = false;
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                yield* tx.update(table, id, data, writeOptions);
                if (id === receipt.eventRowId) {
                  injected = true;
                  return yield* new JazzError({
                    operation: "update",
                    cause: "Lost source termination receipt completion.",
                  });
                }
              }),
            }),
          ),
      };
      const failure = yield* Effect.flip(
        consumeSubscriptionUpdate({ ...options, db: failing }, claim),
      );
      assert.isTrue(injected, `${failure.code}: ${failure.message}`);
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: true });
      const after = yield* billingState(db);
      const source = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
      assert.strictEqual(source.phase, "ended");
      assert.deepStrictEqual(source.endedAt, new Date(endedAt));
      assert.strictEqual(source.planVersionId, seed.paidVersionId);
      assert.deepStrictEqual(
        after.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
        before.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
      );
      assert.deepStrictEqual(
        after.stripeSubscriptions.filter((row) => row.id !== seed.sourceOperationId),
        before.stripeSubscriptions.filter((row) => row.id !== seed.sourceOperationId),
      );
      assert.lengthOf(
        after.subscriptions.filter((row) => row.planVersionId === seed.targetVersionId),
        0,
      );
      assert.sameMembers(
        after.entitlements.map((row) => row.id),
        before.entitlements.map((row) => row.id),
      );
      for (const prior of before.entitlements) {
        const current = after.entitlements.find((row) => row.id === prior.id)!;
        assert.strictEqual(current.periodId, prior.periodId);
        assert.strictEqual(current.baseConsumed, prior.baseConsumed);
        assert.strictEqual(current.periodGranted, prior.periodGranted);
        assert.deepStrictEqual(current.anchorAt, prior.anchorAt);
      }
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
      const completed = after.webhookEvents.find((row) => row.id === receipt.eventRowId)!;
      assert.strictEqual(completed.status, "processed");
      assert.isNull(completed.claimId);
      assert.strictEqual(transport.mutations.length, mutations);
      const requests = transport.requests.length;
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: false });
      assert.strictEqual(transport.requests.length, requests);
      assert.deepStrictEqual(yield* billingState(db), after);
    }),
  );

  // @lat: [[subscriptions#Conflicting and future changes]]
  it.effect.each([
    "preparationWithResume",
    "preparationWithTwoOwners",
    "wrongFrozenOwner",
    "ownerAddedDuringVerification",
  ] as const)("resolves source ownership safely with %s", (scenario) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const upgrade = makeUpgradeTransport(seed);
      yield* subscribe(
        {
          db,
          tables: app,
          apiKey: "unused-local-key",
          approvedReturnOrigins: ["https://example.test"],
          stripeConfig: { httpClient: upgrade.httpClient },
        },
        {
          customerId: seed.customerId,
          planId: "higher",
          requestKey: seed.requestKey,
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        },
      );
      const pending = yield* billingState(db);
      const observed = pending.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      const owner = pending.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId)!;
      const retained = observed.retainedRequests!;
      assert.isNotNull(observed.preparedSourceOperationId);
      const preparation = retained.filter(
        (request) =>
          request.step === "clearCancellation" || request.step === "configureCardCollection",
      );
      assert.isAbove(preparation.length, 0);
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_stripe_subscription, observed.id, {
            preparedSourceOperationId:
              scenario === "wrongFrozenOwner"
                ? seed.futureOperationId
                : observed.preparedSourceOperationId,
            retainedRequests: scenario === "wrongFrozenOwner" ? retained : preparation,
            upgradeRequestId: scenario === "wrongFrozenOwner" ? observed.upgradeRequestId : null,
            upgradeInvoiceId: scenario === "wrongFrozenOwner" ? observed.upgradeInvoiceId : null,
          });
          if (scenario === "preparationWithResume" || scenario === "preparationWithTwoOwners") {
            // Resume retains an assignment; it does not become its creating owner.
            yield* tx.insert(app.synza_stripe_subscription, {
              customerId: owner.customerId,
              planVersionId: owner.planVersionId,
              requestedTransition: scenario === "preparationWithResume" ? "resume" : "selectPlan",
              requestedPlanId: owner.requestedPlanId,
              accountId: owner.accountId,
              livemode: owner.livemode,
              outcome: "accepted",
              outcomeRecordedAt: new Date(scheduledAt),
              subscriptionId: owner.subscriptionId,
              sourceSubscriptionId: owner.subscriptionId,
              sourceAssignmentId:
                scenario === "preparationWithResume" ? seed.sourceAssignmentId : null,
              resultAssignmentId: seed.sourceAssignmentId,
              appliedSubscriptionItemId: owner.appliedSubscriptionItemId,
              appliedPriceId: owner.appliedPriceId,
              status: "active",
              cancelAtPeriodEnd: false,
              recordedAt: new Date(scheduledAt),
              updatedAt: new Date(scheduledAt),
            });
          }
        }),
      );
      const input = {
        ...seed.input,
        eventId: `evt_source_renewal_${scenario}`,
        operationId: seed.operationId,
        planVersionId: seed.targetVersionId,
      } satisfies WebhookProcessingInput;
      const renewalSeed = { ...seed, input };
      const renewal = makeInvoicePaidTransport(renewalSeed);
      Object.assign(renewal.subscription.metadata, upgrade.subscription.metadata);
      renewal.subscription.cancel_at_period_end = false;
      renewal.subscription.cancel_at = null;
      renewal.invoice.parent.subscription_details.metadata = {
        synza_operation_id: seed.operationId,
        synza_plan_version_id: seed.targetVersionId,
      };
      yield* TestClock.setTime(boundary);
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: renewal.httpClient },
      };
      const receipt = yield* receiveWebhookEvent(options, input);
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      let before = yield* billingState(db);
      let injected = false;
      if (scenario === "ownerAddedDuringVerification") {
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        renewal.beforeInvoiceRead = () =>
          runWithServices(
            Effect.gen(function* () {
              if (injected) return;
              yield* billingTransaction(db, (tx) =>
                tx.insert(app.synza_stripe_subscription, {
                  customerId: owner.customerId,
                  planVersionId: owner.planVersionId,
                  requestedTransition: "selectPlan",
                  requestedPlanId: owner.requestedPlanId,
                  accountId: owner.accountId,
                  livemode: owner.livemode,
                  outcome: "accepted",
                  outcomeRecordedAt: new Date(scheduledAt),
                  subscriptionId: owner.subscriptionId,
                  sourceSubscriptionId: owner.subscriptionId,
                  sourceAssignmentId: null,
                  resultAssignmentId: seed.sourceAssignmentId,
                  appliedSubscriptionItemId: owner.appliedSubscriptionItemId,
                  appliedPriceId: owner.appliedPriceId,
                  status: "active",
                  cancelAtPeriodEnd: false,
                  recordedAt: new Date(scheduledAt),
                  updatedAt: new Date(scheduledAt),
                }),
              );
              injected = true;
              before = yield* billingState(db);
            }),
          );
      }
      if (scenario !== "preparationWithResume") {
        const failure = yield* Effect.flip(consumeInvoicePaid(options, claim));
        if (scenario === "ownerAddedDuringVerification") assert.isTrue(injected);
        assert.strictEqual(failure.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.strictEqual(
          before.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processing",
        );
        assert.lengthOf(
          before.subscriptions.filter((row) => row.planVersionId === seed.targetVersionId),
          0,
        );
        assert(renewal.requests.every((request) => request.method === "GET"));
        return;
      }
      assert.deepStrictEqual(yield* consumeInvoicePaid(options, claim), { changed: false });
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
      assert.deepStrictEqual(
        after.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
        before.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
      );
      const source = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
      assert.strictEqual(source.phase, "assigned");
      assert.strictEqual(source.planVersionId, seed.paidVersionId);
      assert.deepStrictEqual(source.coverageEndsAt, new Date(renewalEndsAt));
      assert.lengthOf(after.entitlements, before.entitlements.length);
      assertRenewedAllowances(before, after, renewalSeed);
      const invoice = after.stripeInvoices.find((row) => row.invoiceId === input.invoiceId)!;
      assert.strictEqual(invoice.amountPaid, 2000n);
      assert.strictEqual(invoice.status, "paid");
      assert.strictEqual(
        after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
        "processed",
      );
      assert(renewal.requests.every((request) => request.method === "GET"));
    }),
  );

  it.effect(
    "renews only the source and commits the receipt atomically despite target metadata",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const upgrade = makeUpgradeTransport(seed);
        const upgradeOptions = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          approvedReturnOrigins: ["https://example.test"],
          stripeConfig: { httpClient: upgrade.httpClient },
        };
        assert.strictEqual(
          (yield* subscribe(upgradeOptions, {
            customerId: seed.customerId,
            planId: "higher",
            requestKey: seed.requestKey,
            successUrl: "https://example.test/success",
            cancelUrl: "https://example.test/cancel",
          })).status,
          "interaction_required",
        );
        const pending = yield* billingState(db);
        upgrade.invoice.status = "void";
        upgrade.invoice.status_transitions.voided_at = scheduledAt / 1000 + 1;
        upgrade.payment.status = "canceled";
        upgrade.subscription.pending_update = null;
        yield* TestClock.setTime(scheduledAt + 2000);
        const originalEvent = upgradeInput(seed, upgrade);
        const upgradeReceipt = yield* receiveWebhookEvent(upgradeOptions, originalEvent);
        const upgradeClaim = (yield* claimWebhookEvent(upgradeOptions, upgradeReceipt))!;
        assert.deepStrictEqual(yield* consumeUpgradeNotification(upgradeOptions, upgradeClaim), {
          changed: false,
        });
        const closed = yield* billingState(db);
        const closedUpgrade = closed.stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        assert.strictEqual(closedUpgrade.outcome, "terminalUnpaid");
        assert.isNull(closedUpgrade.resultAssignmentId);
        assert.deepStrictEqual(closed.subscriptions, pending.subscriptions);
        assert.deepStrictEqual(closed.entitlements, pending.entitlements);
        assert.deepStrictEqual(closed.reportReceipts, pending.reportReceipts);
        assert.strictEqual(
          closed.webhookEvents.find((row) => row.id === upgradeReceipt.eventRowId)!.status,
          "processed",
        );

        // Stripe retains the failed upgrade metadata while billing the unchanged source price.
        const input = {
          ...seed.input,
          eventId: "evt_source_renewal_after_unpaid_upgrade",
          operationId: seed.operationId,
          planVersionId: seed.targetVersionId,
        } satisfies WebhookProcessingInput;
        const renewalSeed = { ...seed, input };
        const renewal = makeInvoicePaidTransport(renewalSeed);
        Object.assign(renewal.subscription.metadata, upgrade.subscription.metadata);
        renewal.subscription.cancel_at_period_end = false;
        renewal.subscription.cancel_at = null;
        renewal.invoice.parent.subscription_details.metadata = {
          synza_operation_id: seed.operationId,
          synza_plan_version_id: seed.targetVersionId,
        };
        assert.strictEqual(renewal.subscription.metadata.synza_operation_id, seed.operationId);
        assert.strictEqual(
          renewal.subscription.metadata.synza_plan_version_id,
          seed.targetVersionId,
        );
        assert.strictEqual(renewal.line.pricing.price_details.price, seed.stripePriceId);
        assert.strictEqual(renewal.line.amount, 2000);
        assert.strictEqual(renewal.invoice.amount_paid, 2000);
        yield* TestClock.setTime(boundary);
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: renewal.httpClient },
        };
        const receipt = yield* receiveWebhookEvent(options, input);
        const claim = (yield* claimWebhookEvent(options, receipt))!;
        const before = yield* billingState(db);
        let injected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                  yield* tx.update(table, id, data, writeOptions);
                  if (id === receipt.eventRowId) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: "Lost source renewal receipt completion.",
                    });
                  }
                }),
              }),
            ),
        };
        const failure = yield* Effect.flip(consumeInvoicePaid({ ...options, db: failing }, claim));
        assert.isTrue(injected, `${failure.code}: ${failure.message}`);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.deepStrictEqual(yield* consumeInvoicePaid(options, claim), { changed: false });
        const after = yield* billingState(db);
        const source = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        assert.strictEqual(source.phase, "assigned");
        assert.strictEqual(source.planVersionId, seed.paidVersionId);
        assert.deepStrictEqual(source.coverageEndsAt, new Date(renewalEndsAt));
        assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
        assert.deepStrictEqual(
          after.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
          before.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
        );
        assert.lengthOf(
          after.subscriptions.filter((row) => row.planVersionId === seed.targetVersionId),
          0,
        );
        assert.lengthOf(after.entitlements, before.entitlements.length);
        assertRenewedAllowances(before, after, renewalSeed);
        const invoice = after.stripeInvoices.find((row) => row.invoiceId === input.invoiceId)!;
        assert.strictEqual(invoice.amountPaid, 2000n);
        assert.strictEqual(invoice.status, "paid");
        assert.deepStrictEqual(
          after.stripeInvoices.filter((row) => row.invoiceId !== input.invoiceId),
          before.stripeInvoices,
        );
        const completed = after.webhookEvents.find((row) => row.id === receipt.eventRowId)!;
        assert.strictEqual(completed.status, "processed");
        assert.isNull(completed.claimId);
        const reads = renewal.requests.length;
        assert.deepStrictEqual(yield* consumeInvoicePaid(options, claim), { changed: false });
        assert.strictEqual(renewal.requests.length, reads);
        assert.deepStrictEqual(yield* billingState(db), after);
        assert(renewal.requests.every((request) => request.method === "GET"));
        assert.lengthOf(upgrade.upgrades, 1);
      }),
  );
});
