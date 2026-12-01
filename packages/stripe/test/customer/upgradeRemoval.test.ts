import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { prepareStripeCustomerRemoval } from "#customer/removeStripeCustomer.command.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import type { RequestStep } from "#jazz/stripe.payloads.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { boundary, scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import { seedUpgradePurchase, makeUpgradeTransport } from "../fixtures/upgradePurchase.fixture.ts";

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
    "multiStep",
    "acceptedNative",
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
          step: "upgrade",
          outcome: "unresolved",
          accountId: "acct_local",
          livemode: false,
          method: "POST",
          route: `/v1/subscriptions/${seed.subscriptionId}`,
          targetResourceId: seed.subscriptionId,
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
        };
        if (mode === "preparation" || mode === "resumedPreparation") {
          request = {
            ...request,
            step: "clearCancellation",
            parameters: {
              cancel_at_period_end: false,
              metadata: { ...metadata, synza_transition_step: "clearCancellation" },
            },
            observedResourceId: seed.subscriptionId,
          };
        }
        if (mode === "unknown") request = { ...request, route: "/v1/subscriptions" };
        const removalId = crypto.randomUUID();
        const { ownedEmptyMetadataKeys, ...storedRequest } = request;
        const retained = [storedRequest];
        if (mode === "multiStep") {
          retained.unshift(
            {
              ...storedRequest,
              requestId: crypto.randomUUID(),
              step: "clearCancellation",
              observedResourceId: seed.subscriptionId,
              parameters: { cancel_at_period_end: false },
            },
            {
              ...storedRequest,
              requestId: crypto.randomUUID(),
              step: "configureCardCollection",
              observedResourceId: seed.subscriptionId,
              parameters: { payment_settings: { payment_method_types: ["card"] } },
            },
          );
        }
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            if (mode === "acceptedNative") {
              yield* tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
                accountId: "acct_local",
                livemode: false,
                sourceSubscriptionId: seed.subscriptionId,
                upgradeRequestId: crypto.randomUUID(),
                upgradeInvoiceId: "in_accepted",
                retainedRequests: [],
              });
            }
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
              accountId: "acct_local",
              livemode: false,
              preparedSourceOperationId:
                mode === "resumedWrongOwner" ? crypto.randomUUID() : seed.sourceOperationId,
              preparedSourceItemId: seed.subscriptionItemId,
              preparedSourcePriceId: seed.stripePriceId,
              preparedSourceInvoiceId: "in_source",
              preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
              preparedSourcePeriodEndsAt: new Date(boundary),
              preparedSourceBillingCycleAnchorAt: new Date(sourceStartsAt),
              retainedRequests:
                mode === "unsent" || mode === "resumedUnsent"
                  ? []
                  : retained.map((entry) => ({
                      ...entry,
                      ...(ownedEmptyMetadataKeys
                        ? { ownedEmptyMetadataKeys: [...ownedEmptyMetadataKeys] }
                        : {}),
                    })),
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
        if (mode === "unfinished" || mode === "unknown") {
          assert.strictEqual(result._tag, "Failure");
          assert.isEmpty(mutations);
          assert.deepStrictEqual(yield* billingState(db), before);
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
