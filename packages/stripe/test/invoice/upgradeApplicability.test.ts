import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { billingTransaction } from "synza/effect";

import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore, readStripePurchase } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// @lat: [[stripe#Subscription operations]]
// Real Jazz acceptance and SDK HTTP doubles. Inputs represent verified snapshots;
// these cases do not verify signatures or contact Stripe.
describe("external invoice after an accepted upgrade", () => {
  it.effect.each([
    {
      name: "observes copied metadata without replacing the bound invoice",
      originalRequestKey: false,
    },
    {
      name: "blocks an original request key that contradicts the bound invoice",
      originalRequestKey: true,
    },
    {
      name: "rechecks upgrade applicability after the external invoice read",
      originalRequestKey: false,
      race: true,
    },
  ] as const)("$name", (scenario) =>
    Effect.gen(function* () {
      const { originalRequestKey } = scenario;
      const race = "race" in scenario && scenario.race;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      transport.invoiceMetadataMode = "target";
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        approvedReturnOrigins: ["https://example.test"],
        stripeConfig: { httpClient: transport.httpClient },
      };
      const purchase = {
        customerId: seed.customerId,
        planId: "higher",
        requestKey: seed.requestKey,
        successUrl: "https://example.test/success",
        cancelUrl: "https://example.test/cancel",
      };
      assert.strictEqual((yield* subscribe(options, purchase)).status, "interaction_required");
      const pendingOperation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      const originalUpgradeRequest = pendingOperation.action!;
      const originalPending = yield* billingTransaction(db, (tx) =>
        readStripePurchase(tx, seed.operationId),
      );
      transport.pay();
      transport.apply();
      assert.strictEqual((yield* subscribe(options, purchase)).status, "accepted");
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      const request = originalUpgradeRequest;
      assert.strictEqual(operation.upgradeRequestId, request.requestId);
      assert.isNull(operation.pendingRequestId);
      assert.strictEqual(operation.outcome, "accepted");
      assert.isNotNull(operation.resultAssignmentId);
      assert.strictEqual(operation.upgradeInvoiceId, transport.invoice.id);
      assert.strictEqual(
        transport.invoice.parent.subscription_details.metadata.synza_request_id,
        request.requestId,
      );
      const externalInvoice = {
        ...structuredClone(transport.invoice),
        id: "in_external_update",
        status: "open",
        total: 7301,
        amount_due: 7301,
        amount_paid: 0,
        amount_remaining: 7301,
        hosted_invoice_url: "https://invoice.stripe.test/in_external_update",
      };
      transport.additionalInvoices.push(externalInvoice);
      let changedState: Effect.Success<ReturnType<typeof billingState>> | undefined;
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "external-upgrade-observation",
        makeRequest: async (...args) => {
          const response = await transport.httpClient.makeRequest(...args);
          const url = new URL(args[2], "https://stripe.invalid");
          if (race && !changedState && url.pathname === `/v1/invoices/${externalInvoice.id}`) {
            // @lat: [[stripeNotifications#Notifications and reconciliation]]
            // Applicability can change after provider reads but before acceptance.
            await runPromise(
              billingTransaction(db, (tx) =>
                Effect.gen(function* () {
                  const { observedResourceId: _originalInvoice, ...unboundRequest } =
                    originalUpgradeRequest;
                  const stripeOperation = yield* readStripePurchase(tx, operation.id);
                  yield* tx.update(app.synza_purchases, stripeOperation.purchaseId, {
                    outcome: "unresolved",
                    resultAssignmentId: null,
                  });
                  yield* tx.update(app.synza_stripe_subscription, stripeOperation.id, {
                    upgradeRequestId: null,
                    upgradeInvoiceId: null,
                    pendingRequestId: unboundRequest.requestId,
                    pendingFirstAttemptAt: unboundRequest.firstAttemptAt,
                    pendingSenderRevision: unboundRequest.senderRevision,
                    pendingKind: originalPending.pendingKind,
                    pendingSuccessUrl: originalPending.pendingSuccessUrl,
                    pendingCancelUrl: originalPending.pendingCancelUrl,
                    pendingTargetId: originalPending.pendingTargetId,
                    pendingProrationSecond: originalPending.pendingProrationSecond,
                    pendingSourcePhase: originalPending.pendingSourcePhase,
                  });
                }),
              ),
            );
            changedState = await runPromise(billingState(db));
          }
          return response;
        },
      };
      let notifications = 0;
      const observationOptions = {
        ...options,
        stripeConfig: { httpClient },
        on: {
          "customer.updated": () => {
            notifications++;
          },
        },
      };
      const originalInput = upgradeInput(seed, transport);
      const input = {
        ...originalInput,
        invoiceId: externalInvoice.id,
        requestKey: originalRequestKey ? request.requestId : null,
        operationId:
          externalInvoice.parent.subscription_details.metadata.synza_operation_id ?? null,
        planVersionId:
          externalInvoice.parent.subscription_details.metadata.synza_plan_version_id ?? null,
        metadataRequestId:
          externalInvoice.parent.subscription_details.metadata.synza_request_id ?? null,
        type: "invoice.updated" as const,
      };
      const receipt = yield* receiveWebhookEvent(observationOptions, input);
      const claim = yield* claimWebhookEvent(observationOptions, receipt);
      assert(claim);
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      const reads = transport.requests.length;

      if (originalRequestKey || race) {
        const error = yield* Effect.flip(consumeUpgradeNotification(observationOptions, claim));
        assert.strictEqual(error.code, race ? "CONFLICT" : "OUTCOME_UNKNOWN");
        const after = yield* billingState(db);
        if (race) {
          assert.isDefined(changedState);
          assert.deepStrictEqual(after, changedState);
          const changedOperation = (yield* billingState(db)).stripeSubscriptions.find(
            (row) => row.id === operation.id,
          )!;
          assert.strictEqual(changedOperation.requestKey, operation.requestKey);
          const retained = changedOperation.action!;
          const { observedResourceId: _boundInvoiceId, ...originalRequest } =
            originalUpgradeRequest;
          assert.deepStrictEqual(retained, {
            ...originalRequest,
            observedResourceId: undefined,
          });
          assert.isNull(changedOperation.upgradeRequestId);
          assert.isNull(changedOperation.upgradeInvoiceId);
          assert.isFalse(after.stripeInvoices.some((row) => row.invoiceId === externalInvoice.id));
        } else {
          assert.deepStrictEqual(after, before);
        }
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processing",
        );
      } else {
        assert.deepStrictEqual(yield* consumeUpgradeNotification(observationOptions, claim), {
          changed: false,
        });
        const after = yield* billingState(db);
        const {
          stripeInvoices: beforeInvoices,
          webhookEvents: _beforeEvents,
          ...beforeBusiness
        } = before;
        const {
          stripeInvoices: afterInvoices,
          webhookEvents: _afterEvents,
          ...afterBusiness
        } = after;
        assert.deepStrictEqual(afterBusiness, beforeBusiness);
        assert.deepStrictEqual(
          afterInvoices.filter((row) => row.invoiceId !== externalInvoice.id),
          beforeInvoices,
        );
        const observed = afterInvoices.find((row) => row.invoiceId === externalInvoice.id)!;
        assert.isDefined(observed);
        assert.deepInclude(observed, {
          invoiceId: externalInvoice.id,
          customerId: seed.customerRowId,
          number: externalInvoice.number,
          description: externalInvoice.description,
          hostedUrl: externalInvoice.hosted_invoice_url,
          createdAt: new Date(externalInvoice.created * 1000),
          periodStartAt: new Date(externalInvoice.period_start * 1000),
          periodEndAt: new Date(externalInvoice.period_end * 1000),
          currency: "usd",
          status: "open",
          total: 7301n,
          amountPaid: 0n,
          amountRemaining: 7301n,
        });
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processed",
        );
        assert.isTrue(
          transport.requests
            .slice(reads)
            .some(
              (entry) =>
                new URL(entry.path, "https://stripe.invalid").pathname ===
                `/v1/invoices/${externalInvoice.id}`,
            ),
        );
      }
      assert.strictEqual(notifications, 0);
      assert.strictEqual(transport.mutations.length, mutations);
      assert.isFalse(
        transport.requests.slice(reads).some((entry) => {
          const path = new URL(entry.path, "https://stripe.invalid").pathname;
          return path === `/v1/invoices/${transport.invoice.id}` || path.startsWith("/v1/charges/");
        }),
      );
    }),
  );
});
