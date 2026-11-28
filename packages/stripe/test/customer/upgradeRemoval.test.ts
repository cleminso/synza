import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";
import { prepareStripeCustomerRemoval } from "../../src/customer/removeStripeCustomer.command.ts";
import { stripeRequestOptions } from "../../src/internal/stripeRequest.ts";
import type { RequestStep } from "../../src/jazz/stripe.payloads.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { seedUpgradePurchase, makeUpgradeTransport } from "../fixtures/upgradePurchase.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { boundary, scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";

// @lat: [[stripeExecution#Customer removal coordination]]
// Native Jazz storage and SDK HTTP doubles; no live Stripe.
describe("upgrade removal", () => {
  for (const mode of [
    "upgrade",
    "preparation",
    "unsent",
    "unfinished",
    "unknown",
    "nonterminal",
    "resumedUpgrade",
    "resumedPreparation",
    "resumedUnsent",
    "resumedWrongOwner",
  ] as const) {
    it.effect(`handles ${mode} work without activation or another upgrade`, () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const requestId = crypto.randomUUID();
        const metadata = {
          synza_operation_id: seed.operationId,
          synza_plan_version_id: seed.targetVersionId,
          synza_request_id: requestId,
          synza_transition_step: "upgrade",
        };
        let request: RequestStep = {
          requestId,
          outcome: "unresolved",
          accountId: "acct_local",
          livemode: false,
          method: "POST",
          route: `/v1/subscriptions/${seed.subscriptionId}`,
          targetResourceId: seed.subscriptionId,
          idempotencyKey: requestId,
          apiVersion: stripeRequestOptions.apiVersion,
          firstAttemptAt: new Date(scheduledAt).toISOString(),
          ...(mode === "unfinished"
            ? {}
            : { senderFinishedAt: new Date(scheduledAt).toISOString() }),
          observedResourceId: "in_upgrade",
          parameters: {
            payment_behavior: "pending_if_incomplete",
            proration_behavior: "always_invoice",
            billing_cycle_anchor: { type: "unchanged" },
            proration_date: scheduledAt / 1000,
            items: [{ id: seed.subscriptionItemId, price: "price_higher", quantity: 1 }],
            metadata,
          },
          upgradeContext: {
            sourceOperationId: seed.sourceOperationId,
            sourceInvoiceId: "in_source",
            periodStartsAt: sourceStartsAt / 1000,
            periodEndsAt: boundary / 1000,
            billingCycleAnchor: sourceStartsAt / 1000,
          },
        };
        if (mode === "preparation" || mode === "resumedPreparation") {
          const { upgradeContext: _, ...preparation } = request;
          request = {
            ...preparation,
            parameters: {
              cancel_at_period_end: false,
              metadata: { ...metadata, synza_transition_step: "clearCancellation" },
            },
            observedResourceId: seed.subscriptionId,
          };
        }
        if (mode === "unknown") request = { ...request, route: "/v1/subscriptions" };
        if (mode === "resumedWrongOwner")
          request = {
            ...request,
            upgradeContext: { ...request.upgradeContext!, sourceOperationId: crypto.randomUUID() },
          };
        const removalId = crypto.randomUUID();
        const { ownedEmptyMetadataKeys, ...storedRequest } = request;
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            if (mode.startsWith("resumed")) {
              const original = (yield* tx.all(
                app.synza_stripe_subscription.where({ id: seed.sourceOperationId }),
              ))[0]!;
              const { id: _, ...history } = original;
              yield* tx.insert(app.synza_stripe_subscription, {
                ...history,
                requestedTransition: "resume",
                requestKey: crypto.randomUUID(),
                sourceAssignmentId: seed.sourceAssignmentId,
                sourceSubscriptionId: seed.subscriptionId,
                retainedRequests: [],
              });
            }
            yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
              retainedRequests:
                mode === "unsent" || mode === "resumedUnsent"
                  ? []
                  : [
                      {
                        ...storedRequest,
                        ...(ownedEmptyMetadataKeys
                          ? { ownedEmptyMetadataKeys: [...ownedEmptyMetadataKeys] }
                          : {}),
                      },
                    ],
            });
          }),
        );
        const before = yield* billingState(db);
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
        if (mode === "unfinished" || mode === "unknown" || mode === "resumedWrongOwner") {
          assert.strictEqual(result._tag, "Failure");
          assert.isEmpty(mutations);
          assert.deepStrictEqual(yield* billingState(db), before);
          return;
        }
        if (mode === "nonterminal") {
          assert.strictEqual(result._tag, "Failure");
          assert.deepStrictEqual(
            (yield* billingState(db)).stripeSubscriptions,
            before.stripeSubscriptions,
          );
          assert.deepStrictEqual(mutations, [`DELETE /v1/customers/${seed.stripeCustomerId}`]);
          return;
        }
        assert.strictEqual(result._tag, "Success");
        if (result._tag !== "Success") return;
        assert.deepStrictEqual(
          (yield* billingState(db)).stripeSubscriptions,
          before.stripeSubscriptions,
        );
        yield* db.serializableTransaction(result.success);
        const after = yield* billingState(db);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "confirmedFailure",
        );
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(mutations, [`DELETE /v1/customers/${seed.stripeCustomerId}`]);
      }),
    );
  }
});
