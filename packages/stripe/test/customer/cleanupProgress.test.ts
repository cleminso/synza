import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { prepareStripeCustomerRemoval } from "#customer/removeStripeCustomer.command.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// @lat: [[stripeExecution#Customer removal coordination]]
// Native Jazz acceptance and an SDK HTTP double; no live provider evidence.
describe("Customer cleanup progress", () => {
  it.effect(
    "retains resource proof without parameters or observation timestamps across a lost checkpoint",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const removalId = crypto.randomUUID();
        const stripeCustomerId = "cus_cleanup";
        const checkoutId = "cs_cleanup";
        const scheduleId = "sub_sched_cleanup";
        const subscriptionId = "sub_cleanup";
        const now = new Date(0);
        const customerRowId = yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(app.synza_customers, {
              customerId: "cleanup-customer",
              billingSequence: 0n,
              removalId,
              recordedAt: now,
              updatedAt: now,
            });
            yield* tx.insert(app.synza_stripe_customer, {
              customerId: customer.id,
              stripeCustomerId,
              recordedAt: now,
              updatedAt: now,
            });
            return customer.id;
          }),
        );
        const before = yield* billingState(db);
        assert.isEmpty(before.subscriptions);
        assert.isEmpty(before.entitlements);

        let expired = false;
        let canceled = false;
        let deleted = false;
        const requests: Array<{
          method: string;
          route: string;
          headers: Record<string, string | number | string[]>;
          body: string;
        }> = [];
        const owner = { customer: stripeCustomerId, livemode: false };
        const checkout = () => ({
          ...owner,
          id: checkoutId,
          status: expired ? "expired" : "open",
          mode: "subscription",
        });
        const schedule = () => ({
          ...owner,
          id: scheduleId,
          status: canceled ? "canceled" : "active",
          subscription: subscriptionId,
          released_subscription: null,
        });
        const subscription = () => ({
          ...owner,
          id: subscriptionId,
          status: deleted ? "canceled" : "active",
        });
        const list = (data: unknown[]) => ({ object: "list", data, has_more: false });
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "cleanup-progress",
          makeRequest: async (_host, _port, path, method, headers, body) => {
            const url = new URL(path, "https://stripe.invalid");
            requests.push({ method, route: url.pathname, headers: { ...headers }, body });
            let data: unknown;
            if (method === "GET" && url.pathname === "/v1/account") {
              data = { id: "acct_local", object: "account" };
            } else if (method === "GET" && url.pathname === "/v1/balance") {
              data = { object: "balance", livemode: false };
            } else if (url.pathname === `/v1/customers/${stripeCustomerId}`) {
              if (method === "DELETE") deleted = true;
              else assert.strictEqual(method, "GET");
              data = {
                id: stripeCustomerId,
                livemode: false,
                ...(deleted ? { deleted: true } : {}),
              };
            } else if (method === "GET" && url.pathname === "/v1/checkout/sessions") {
              data = list([checkout()]);
            } else if (method === "GET" && url.pathname === "/v1/subscription_schedules") {
              data = list([schedule()]);
            } else if (method === "GET" && url.pathname === "/v1/subscriptions") {
              data = list(deleted ? [] : [subscription()]);
            } else if (method === "GET" && url.pathname === `/v1/checkout/sessions/${checkoutId}`) {
              data = checkout();
            } else if (
              method === "POST" &&
              url.pathname === `/v1/checkout/sessions/${checkoutId}/expire`
            ) {
              expired = true;
              data = checkout();
            } else if (
              method === "GET" &&
              url.pathname === `/v1/subscription_schedules/${scheduleId}`
            ) {
              data = schedule();
            } else if (
              method === "POST" &&
              url.pathname === `/v1/subscription_schedules/${scheduleId}/cancel`
            ) {
              canceled = true;
              data = schedule();
            } else if (method === "GET" && url.pathname === `/v1/subscriptions/${subscriptionId}`) {
              data = subscription();
            } else {
              throw new Error(`Unexpected Stripe request: ${method} ${path}`);
            }
            return {
              getStatusCode: () => 200,
              getHeaders: () => ({}),
              getRawResponse: () => data,
              toJSON: async () => data,
              toStream: () => {
                throw new Error("Unexpected stream.");
              },
            };
          },
        };
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
        };
        let rejectedCheckpoint = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, updateOptions) {
                  yield* tx.update(table, id, data, updateOptions);
                  if (!Object.is(table, app.synza_stripe_customer) || rejectedCheckpoint) return;
                  const rows = yield* tx.all(
                    app.synza_stripe_customer.where({ customerId: customerRowId }),
                  );
                  if (
                    rows[0]?.retainedRequests?.some(
                      (entry) =>
                        entry.route === `/v1/subscription_schedules/${scheduleId}/cancel` &&
                        entry.outcome === "verifiedResult",
                    )
                  ) {
                    rejectedCheckpoint = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Lost schedule cleanup checkpoint."),
                    });
                  }
                }),
              }),
            ),
        };
        const interrupted = yield* Effect.result(
          prepareStripeCustomerRemoval({ ...options, db: failing }, customerRowId, removalId),
        );
        assert.isTrue(rejectedCheckpoint);
        assert.strictEqual(interrupted._tag, "Failure");
        assert.isFalse(deleted);
        const pending = (yield* billingState(db)).stripeCustomers[0]!.retainedRequests!;
        const original = pending.find((entry) => entry.targetResourceId === scheduleId)!;
        assert.strictEqual(original.outcome, "unresolved");
        assert.isString(original.firstAttemptAt);

        const accept = yield* prepareStripeCustomerRemoval(options, customerRowId, removalId);
        yield* db.serializableTransaction(accept);
        const after = yield* billingState(db);
        const association = after.stripeCustomers[0]!;
        assert.deepStrictEqual(association.removalCleanup, {
          discoveryComplete: true,
          checkoutSessionIds: [checkoutId],
          scheduleIds: [scheduleId],
          subscriptionIds: [subscriptionId],
        });
        const retained = association.retainedRequests!;
        assert.strictEqual(
          retained.find((entry) => entry.targetResourceId === scheduleId)!.requestId,
          original.requestId,
        );
        const expectedSteps = [
          ["POST", `/v1/checkout/sessions/${checkoutId}/expire`, checkoutId],
          ["POST", `/v1/subscription_schedules/${scheduleId}/cancel`, scheduleId],
          ["DELETE", `/v1/customers/${stripeCustomerId}`, stripeCustomerId],
          ["GET", `/v1/subscriptions/${subscriptionId}`, subscriptionId],
        ];
        assert.deepStrictEqual(
          retained.map((entry) => [entry.method, entry.route, entry.targetResourceId]),
          expectedSteps,
        );
        for (const entry of retained) {
          assert.isString(entry.requestId);
          assert.strictEqual(entry.accountId, "acct_local");
          assert.strictEqual(entry.livemode, false);
          assert.strictEqual(entry.apiVersion, stripeRequestOptions.apiVersion);
          assert.strictEqual(entry.outcome, "verifiedResult");
          assert.strictEqual(entry.observedResourceId, entry.targetResourceId);
        }
        const mutations = requests.filter((request) => request.method !== "GET");
        assert.deepStrictEqual(
          mutations.map((request) => [request.method, request.route]),
          expectedSteps.slice(0, 3).map(([method, route]) => [method, route]),
        );
        const cancellation = mutations.find((request) => request.route.endsWith("/cancel"))!;
        assert.deepStrictEqual(Object.fromEntries(new URLSearchParams(cancellation.body)), {
          invoice_now: "false",
          prorate: "false",
        });
        for (const request of requests) {
          const key = Object.entries(request.headers).find(
            ([name]) => name.toLowerCase() === "idempotency-key",
          )?.[1];
          if (request.method === "POST") {
            assert.strictEqual(
              key,
              retained.find((entry) => entry.route === request.route)!.requestId,
            );
          } else {
            assert.isUndefined(key);
          }
        }
        const retry = yield* prepareStripeCustomerRemoval(options, customerRowId, removalId);
        yield* db.serializableTransaction(retry);
        const replayed = yield* billingState(db);
        assert.deepStrictEqual(replayed.stripeCustomers, after.stripeCustomers);
        assert.deepStrictEqual(
          requests.filter((request) => request.method !== "GET"),
          mutations,
        );
        assert.deepStrictEqual(replayed.customers, before.customers);
        assert.deepStrictEqual(replayed.subscriptions, before.subscriptions);
        assert.deepStrictEqual(replayed.entitlements, before.entitlements);

        // Inspect raw stored JSON, not a decoder that can discard excess fields.
        for (const entry of [...pending, ...retained]) {
          assert.notProperty(entry, "parameters");
          assert.notProperty(entry, "outcomeObservedAt");
        }
      }),
  );
});
