import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { readCustomerAction } from "#customer/customer.storage.ts";
import { prepareStripeCustomerRemoval } from "#customer/removeStripeCustomer.command.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// @lat: [[stripeExecution#Customer removal coordination]]
// Native Jazz acceptance and an SDK HTTP double; no live provider evidence.
describe("Customer cleanup progress", () => {
  it.effect.each([
    { kind: "expireCheckout", failure: "retirement" },
    { kind: "cancelSchedule", failure: "retirement" },
    { kind: "cancelSchedule", failure: "stopWrite" },
    { kind: "expireCheckout", failure: "staleCompletion" },
    { kind: "expireCheckout", failure: "delayedSender" },
    { kind: "cancelSchedule", failure: "retryCutoff" },
    { kind: "cancelSchedule", failure: "staleVerification" },
    { kind: "cancelSchedule", failure: "senderProofLost" },
  ] as const)(
    "keeps compact $kind safe across $failure",
    ({ kind, failure }) =>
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
        let checkedDelayedSender = false;
        let delayedReentryResult: "Success" | "Failure" | undefined;
        const delayedReentryStates: Array<Effect.Success<ReturnType<typeof billingState>>> = [];
        const delayedReentryTargetReads: number[] = [];
        let changedGeneration = false;
        let beforeTargetRead: (() => Promise<void>) | undefined;
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const originalTarget = kind === "expireCheckout" ? checkoutId : scheduleId;
        const afterMutation = async () => {
          if (failure === "delayedSender" && !checkedDelayedSender) {
            checkedDelayedSender = true;
            delayedReentryStates.push(await run(billingState(db)));
            delayedReentryTargetReads.push(
              requests.filter(
                (request) => request.method === "GET" && request.route.endsWith(originalTarget),
              ).length,
            );
            const result = await run(
              Effect.result(prepareStripeCustomerRemoval(options, customerRowId, removalId)),
            );
            delayedReentryResult = result._tag;
            delayedReentryStates.push(await run(billingState(db)));
            delayedReentryTargetReads.push(
              requests.filter(
                (request) => request.method === "GET" && request.route.endsWith(originalTarget),
              ).length,
            );
          }
          if (failure === "staleCompletion" && !changedGeneration) {
            changedGeneration = true;
            const association = (await run(billingState(db))).stripeCustomers[0]!;
            await run(
              db.serializableTransaction((tx) =>
                tx.update(app.synza_stripe_customer, association.id, {
                  pendingRequestId: crypto.randomUUID(),
                }),
              ),
            );
          }
          if (failure === "retryCutoff") {
            await run(TestClock.adjust("24 hours"));
            throw new Error("Lost cleanup response.");
          }
        };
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
              if (kind === "expireCheckout") await afterMutation();
              data = checkout();
            } else if (
              method === "GET" &&
              url.pathname === `/v1/subscription_schedules/${scheduleId}`
            ) {
              await beforeTargetRead?.();
              data = schedule();
            } else if (
              method === "POST" &&
              url.pathname === `/v1/subscription_schedules/${scheduleId}/cancel`
            ) {
              canceled = true;
              if (kind === "cancelSchedule") await afterMutation();
              data = schedule();
            } else if (method === "GET" && url.pathname === `/v1/subscriptions/${subscriptionId}`) {
              throw new Error("Subscription GET is unavailable after confirmed Customer DELETE.");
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
          stripeConfig: { httpClient, maxNetworkRetries: failure === "retryCutoff" ? 2 : 0 },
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
                    (failure === "stopWrite"
                      ? rows[0]?.pendingPhase === kind && rows[0].pendingSenderStopped
                      : rows[0]?.pendingPhase === null) &&
                    (kind === "expireCheckout" ? expired : canceled)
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
        assert.strictEqual(rejectedCheckpoint, failure !== "staleCompletion");
        assert.strictEqual(interrupted._tag, "Failure");
        assert.isFalse(deleted);
        const pending = (yield* billingState(db)).stripeCustomers[0]!;
        const original = readCustomerAction(pending)!;
        assert.strictEqual(original.phase, kind);
        assert.strictEqual(original.targetId, kind === "expireCheckout" ? checkoutId : scheduleId);
        if (failure === "stopWrite" || failure === "staleCompletion")
          assert.isFalse(original.senderStopped);
        else assert.isTrue(original.senderStopped);
        assert.notProperty(original, "firstAttemptAt");

        if (failure === "stopWrite" || failure === "staleCompletion") {
          const targetReads = requests.filter(
            (request) => request.method === "GET" && request.route.endsWith(originalTarget),
          ).length;
          const mutations = requests.filter((request) => request.method !== "GET");
          const result = yield* Effect.result(
            prepareStripeCustomerRemoval(options, customerRowId, removalId),
          );
          assert.strictEqual(result._tag, "Failure");
          assert.deepStrictEqual((yield* billingState(db)).stripeCustomers[0], pending);
          assert.deepStrictEqual(
            requests.filter((request) => request.method !== "GET"),
            mutations,
          );
          assert.strictEqual(
            requests.filter(
              (request) => request.method === "GET" && request.route.endsWith(originalTarget),
            ).length,
            targetReads,
          );
          assert.isFalse(deleted);
          return;
        }
        if (failure === "delayedSender") {
          assert.isTrue(checkedDelayedSender);
          assert.strictEqual(delayedReentryResult, "Failure");
          assert.lengthOf(delayedReentryStates, 2);
          assert.deepStrictEqual(delayedReentryStates[1], delayedReentryStates[0]);
          assert.lengthOf(delayedReentryTargetReads, 2);
          assert.strictEqual(delayedReentryTargetReads[1], delayedReentryTargetReads[0]);
        }
        if (failure === "staleVerification" || failure === "senderProofLost") {
          const successorId = crypto.randomUUID();
          const changedEvidence =
            failure === "staleVerification"
              ? { pendingRequestId: successorId }
              : { pendingSenderStopped: false };
          beforeTargetRead = async () => {
            beforeTargetRead = undefined;
            await run(
              db.serializableTransaction((tx) =>
                tx.update(app.synza_stripe_customer, pending.id, changedEvidence),
              ),
            );
          };
          const mutations = requests.filter((request) => request.method !== "GET");
          const result = yield* Effect.result(
            prepareStripeCustomerRemoval(options, customerRowId, removalId),
          );
          assert.strictEqual(result._tag, "Failure");
          const successor = (yield* billingState(db)).stripeCustomers[0]!;
          assert.deepStrictEqual(successor, { ...pending, ...changedEvidence });
          assert.deepStrictEqual(
            requests.filter((request) => request.method !== "GET"),
            mutations,
          );
          assert.isFalse(deleted);
          return;
        }
        const accept = yield* prepareStripeCustomerRemoval(options, customerRowId, removalId);
        yield* db.serializableTransaction(accept);
        const after = yield* billingState(db);
        const association = after.stripeCustomers[0]!;
        const action = readCustomerAction(association)!;
        const expectedSteps = [
          ["POST", `/v1/checkout/sessions/${checkoutId}/expire`],
          ["POST", `/v1/subscription_schedules/${scheduleId}/cancel`],
          ["DELETE", `/v1/customers/${stripeCustomerId}`],
        ];
        assert.strictEqual(action.phase, "customerDeleted");
        assert.isFalse(requests.some((request) => request.route.startsWith("/v1/subscriptions")));
        assert.isString(action.requestId);
        assert.strictEqual(action.accountId, "acct_local");
        assert.strictEqual(action.livemode, false);
        assert.notProperty(action, "apiVersion");
        assert.strictEqual(action.targetId, stripeCustomerId);
        const mutations = requests.filter((request) => request.method !== "GET");
        assert.deepStrictEqual(
          mutations.map((request) => [request.method, request.route]),
          expectedSteps,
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
            assert.isString(key);
            if (request.route.endsWith(kind === "expireCheckout" ? "/expire" : "/cancel"))
              assert.strictEqual(key, original.requestId);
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

        // Inspect stored rows, not decoded actions that can discard excess fields.
        assert.notProperty(pending, "retainedRequests");
        assert.notProperty(association, "retainedRequests");
      }),
    15000,
  );
});
