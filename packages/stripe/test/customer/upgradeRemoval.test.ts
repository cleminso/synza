import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { prepareStripeCustomerRemoval } from "#customer/removeStripeCustomer.command.ts";
import { clearPurchaseAction } from "#subscription/purchase.storage.ts";

import {
  billingState,
  insertPurchase,
  openWebhookStore,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { boundary, scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import { seedUpgradePurchase, makeUpgradeTransport } from "../fixtures/upgradePurchase.fixture.ts";

// @lat: [[stripeExecution#Customer removal coordination]]
// Native Jazz storage and SDK HTTP doubles; no live Stripe.
describe("upgrade removal", () => {
  for (const mode of [
    "unfinished",
    "unknown",
    "nonterminal",
    "resumedUpgrade",
    "resumedPreparation",
    "resumedUnsent",
    "resumedWrongOwner",
    "acceptedNative",
  ] as const) {
    it.effect(`handles ${mode} work without activation or another upgrade`, () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const requestId = crypto.randomUUID();
        const step = mode === "resumedPreparation" ? "clearCancellation" : "upgrade";
        const removalId = crypto.randomUUID();
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            if (mode === "acceptedNative") {
              // Native upgrade evidence needs a retained paid source creator.
              const [currentSource] = yield* tx.all(
                app.synza_subscriptions.where({ id: seed.sourceAssignmentId }),
              );
              const [currentVersion] = yield* tx.all(
                app.synza_products.where({ id: seed.paidVersionId }),
              );
              const { id: _versionId, ...terms } = currentVersion!;
              const priorVersion = yield* tx.insert(app.synza_products, {
                ...terms,
                planId: "lower",
                amountMinor: 1000n,
              });
              const prior = yield* tx.insert(app.synza_subscriptions, {
                customerId: seed.customerRowId,
                planVersionId: priorVersion.id,
                phase: "ended",
                effectiveAt: new Date(sourceStartsAt - 1000),
                activationSequence: 0n,
                endedAt: new Date(sourceStartsAt),
                endSequence: currentSource!.activationSequence,
                coverageEndsAt: new Date(sourceStartsAt),
              });
              yield* insertPurchase(
                tx,
                {
                  customerId: seed.customerRowId,
                  requestKey: crypto.randomUUID(),
                  planVersionId: priorVersion.id,
                  outcome: "accepted",
                  resultAssignmentId: prior.id,
                  admittedAt: new Date(sourceStartsAt - 1000),
                },
                {
                  subscriptionId: seed.subscriptionId,
                  appliedSubscriptionItemId: seed.subscriptionItemId,
                  appliedPriceId: "price_lower",
                },
              );
              yield* tx.update(app.synza_purchases, seed.sourceOperationId, {
                sourceAssignmentId: prior.id,
              });
              yield* tx.update(app.synza_subscriptions, seed.sourceAssignmentId, {
                sourceAssignmentId: prior.id,
              });
              yield* updateStripePurchase(tx, seed.sourceOperationId, {
                upgradeRequestId: crypto.randomUUID(),
                upgradeInvoiceId: "in_accepted",
                ...clearPurchaseAction,
              });
            }
            if (mode.startsWith("resumed")) {
              const original = (yield* tx.all(
                app.synza_purchases.where({ id: seed.sourceOperationId }),
              ))[0]!;
              const { id: _, ...history } = original;
              yield* insertPurchase(
                tx,
                {
                  ...history,
                  requestKey: crypto.randomUUID(),
                  sourceAssignmentId: seed.sourceAssignmentId,
                  resultAssignmentId: seed.sourceAssignmentId,
                },
                {},
              );
            }
            yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            yield* tx.update(app.synza_purchases, seed.operationId, {
              sourceAssignmentId:
                mode === "resumedWrongOwner" ? crypto.randomUUID() : seed.sourceAssignmentId,
            });
            yield* updateStripePurchase(tx, seed.operationId, {
              preparedSourceInvoiceId: "in_source",
              preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
              preparedSourcePeriodEndsAt: new Date(boundary),
              preparedSourceBillingCycleAnchorAt: new Date(sourceStartsAt),
              ...(mode === "resumedUnsent"
                ? clearPurchaseAction
                : {
                    pendingRequestId: requestId,
                    pendingFirstAttemptAt: new Date(scheduledAt),
                    pendingSenderRevision: mode === "unfinished" ? null : crypto.randomUUID(),
                    pendingKind:
                      mode === "unknown"
                        ? null
                        : step === "upgrade"
                          ? "upgrade"
                          : "clearCancellation",
                    pendingProrationSecond:
                      mode !== "unknown" && step === "upgrade" ? scheduledAt / 1000 : null,
                    ...(step === "upgrade"
                      ? {
                          upgradeRequestId: requestId,
                          upgradeInvoiceId: "in_upgrade",
                        }
                      : {}),
                  }),
            });
          }),
        );
        const before = yield* billingState(db);
        if (mode !== "resumedWrongOwner")
          assert.lengthOf(before.stripeSubscriptions, before.stripePurchaseExtensions.length);
        let deleted = false;
        const mutations: string[] = [];
        const reply = (value: unknown): Stripe.HttpClientResponse => ({
          getStatusCode: () => 200,
          getHeaders: () => ({}),
          getRawResponse: () => value,
          toJSON: async () => value,
          toStream: () => {
            throw new Error("Unexpected stream");
          },
        });
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "upgrade-removal",
          makeRequest: async (...args) => {
            const [, , path, method] = args;
            const url = new URL(path, "https://stripe.invalid");
            if (method !== "GET") mutations.push(`${method} ${url.pathname}`);
            if (url.pathname === `/v1/customers/${seed.stripeCustomerId}`) {
              if (method === "DELETE") {
                deleted = true;
                if (mode !== "nonterminal") transport.subscription.status = "canceled";
              }
              return reply({
                id: seed.stripeCustomerId,
                livemode: false,
                ...(deleted ? { deleted: true } : {}),
              });
            }
            if (["/v1/checkout/sessions", "/v1/subscription_schedules"].includes(url.pathname))
              return reply({ object: "list", data: [], has_more: false });
            if (url.pathname === "/v1/subscriptions")
              return reply({
                object: "list",
                data: deleted ? [] : [transport.subscription],
                has_more: false,
              });
            return transport.httpClient.makeRequest(...args);
          },
        };
        const result = yield* Effect.result(
          prepareStripeCustomerRemoval(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient, maxNetworkRetries: 0 },
            },
            seed.customerRowId,
            removalId,
          ),
        );
        // @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
        // A missing captured source is invalid ownership, not missing
        // commercial history. A resume alias cannot repair that binding.
        if (mode === "unfinished" || mode === "unknown" || mode === "resumedWrongOwner") {
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
          assert.isEmpty(mutations);
          assert.deepStrictEqual(yield* billingState(db), before);
          return;
        }
        assert.strictEqual(
          result._tag,
          "Success",
          result._tag === "Failure"
            ? `${result.failure.code}: ${result.failure.message}`
            : undefined,
        );
        if (result._tag !== "Success") return;
        assert.deepStrictEqual(
          (yield* billingState(db)).stripeSubscriptions,
          before.stripeSubscriptions,
        );
        yield* db.serializableTransaction(result.success);
        const after = yield* billingState(db);
        assert.strictEqual(
          after.purchases.find((row) => row.id === seed.operationId)!.outcome,
          "confirmedFailure",
        );
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(mutations, [`DELETE /v1/customers/${seed.stripeCustomerId}`]);
      }),
    );
  }
});
