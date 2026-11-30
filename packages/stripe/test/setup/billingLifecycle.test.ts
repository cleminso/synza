import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz, JazzError, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { stripe } from "@synza/stripe";
import { feature, plan, type SubscriptionSummary } from "synza";
import {
  acceptReadyVersions,
  createSynza as createBilling,
  retainCatalogVersions,
  upsertCustomer,
} from "synza/effect";

import type { SubscriptionCallbacks } from "#effect.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";

import { billingState, openWebhookStore, startStripeBilling } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import {
  assertRenewedAllowances,
  makeInvoicePaidTransport,
  renewalEndsAt,
  seedInvoicePaid,
} from "../fixtures/invoicePaid.fixture.ts";
import {
  boundary,
  makeScheduledFreeTransport,
  seedScheduledFree,
} from "../fixtures/scheduledFree.fixture.ts";

const signingSecret = "whsec_runtime_fixture";
const webhookRequest = (object: unknown, type = "invoice.paid", eventId = "evt_invoice_paid") => {
  const payload = JSON.stringify({
    id: eventId,
    object: "event",
    type,
    api_version: stripeApiVersion,
    livemode: false,
    data: { object },
  });
  return new Request("https://app.example/synza/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret: signingSecret,
      }),
    },
    body: payload,
  });
};

describe("Assembled Stripe billing", () => {
  // @lat: [[appEvents#Trigger scope]]
  // @lat: [[appEvents#Dispatch and failures]]
  it.effect.each(["effect", "promise"] as const)(
    "notifies for initial and later setup defaults, not unchanged upserts on %s",
    (surface) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const versions = yield* retainCatalogVersions(db, app, {
          plans: ["main", "extra"].map((group) =>
            plan({
              id: `default-${group}`,
              group,
              isDefault: true,
              includes: [
                feature({ id: `messages-${group}`, kind: "metered", unit: "message" })({
                  limit: 10,
                  reset: "year",
                }),
              ],
            }),
          ),
        });
        yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
        const observed: Array<Effect.Success<ReturnType<typeof billingState>>> = [];
        const notifications: unknown[] = [];
        const summaries: Array<readonly SubscriptionSummary[]> = [];
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        const on = {
          "customer.updated": async (event) => {
            notifications.push(event);
            summaries.push(event.payload.subscriptions);
            observed.push(await runWithServices(billingState(db)));
          },
          "*": (event) => {
            notifications.push(event);
          },
        } satisfies SubscriptionCallbacks;
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
          on,
        });
        on["customer.updated"] = async () => {
          assert.fail("Setup must retain its configured handler.");
        };
        on["*"] = () => {
          assert.fail("Setup must retain its configured catch-all handler.");
        };
        const upsert = (input: Parameters<typeof runtime.effects.upsertCustomer>[0]) =>
          surface === "effect"
            ? runtime.effects.upsertCustomer(input)
            : Effect.promise(() => runtime.promise.upsertCustomer(input));
        assert.deepStrictEqual(yield* upsert({ id: "setup-callback" }), { id: "setup-callback" });
        assert.deepStrictEqual(notifications, [
          { payload: { customerId: "setup-callback", subscriptions: summaries[0] } },
          {
            event: {
              name: "customer.updated",
              payload: {
                customerId: "setup-callback",
                subscriptions: summaries[0],
              },
            },
          },
        ]);
        assert.sameDeepMembers(
          [...summaries[0]!],
          ["main", "extra"].map((group) => ({
            planId: `default-${group}`,
            phase: "assigned",
            scheduledFor: null,
            billingStatus: null,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: null,
          })),
        );
        assert.lengthOf(observed, 1);
        const customer = observed[0]!.customers.find((row) => row.customerId === "setup-callback")!;
        const assignments = observed[0]!.subscriptions.filter(
          (row) => row.customerId === customer.id,
        );
        const allowances = observed[0]!.entitlements.filter(
          (row) => row.customerId === customer.id,
        );
        assert.lengthOf(assignments, 2);
        assert.sameMembers(
          assignments.map((row) => row.planVersionId),
          versions.map((row) => row.id),
        );
        assert.isTrue(assignments.every((row) => row.phase === "assigned"));
        assert.lengthOf(allowances, 2);
        assert.sameMembers(
          allowances.map((row) => row.subscriptionId),
          assignments.map((row) => row.id),
        );
        assert.isTrue(allowances.every((row) => row.limit === 10n && row.baseConsumed === 0n));
        yield* upsert({ id: "setup-callback" });
        yield* upsert({ id: "setup-callback", name: "Changed profile" });
        assert.lengthOf(notifications, 2);
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, observed[0]!.subscriptions);
        assert.deepStrictEqual(after.entitlements, observed[0]!.entitlements);

        const usage = {
          customerId: "setup-callback",
          featureId: "messages-main",
          attemptId: "before-later-default",
          amount: 3,
        };
        assert.deepStrictEqual(
          yield* surface === "effect"
            ? runtime.effects.report(usage)
            : Effect.promise(() => runtime.promise.report(usage)),
          { success: true, consumed: 3n },
        );
        const beforeLaterDefault = yield* billingState(db);
        const laterVersions = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "default-later",
              group: "later",
              isDefault: true,
              includes: [
                feature({ id: "messages-later", kind: "metered", unit: "message" })({
                  limit: 20,
                  reset: "year",
                }),
              ],
            }),
          ],
        });
        yield* acceptReadyVersions(db, app, laterVersions, () =>
          Effect.die("Unexpected paid mapping."),
        );
        assert.deepStrictEqual(yield* upsert({ id: "setup-callback" }), {
          id: "setup-callback",
          name: "Changed profile",
        });
        assert.lengthOf(notifications, 4);
        assert.deepStrictEqual(notifications.slice(2), [
          { payload: { customerId: "setup-callback", subscriptions: summaries[1] } },
          {
            event: {
              name: "customer.updated",
              payload: {
                customerId: "setup-callback",
                subscriptions: summaries[1],
              },
            },
          },
        ]);
        assert.sameDeepMembers(
          [...summaries[1]!],
          [
            ...summaries[0]!,
            {
              planId: "default-later",
              phase: "assigned",
              scheduledFor: null,
              billingStatus: null,
              currentPeriodStart: null,
              currentPeriodEnd: null,
              cancelAtPeriodEnd: null,
            },
          ],
        );
        assert.lengthOf(observed, 2);
        const laterState = observed[1]!;
        assert.strictEqual(
          laterState.customers.find((row) => row.customerId === "setup-callback")!.id,
          customer.id,
        );
        const laterAssignments = laterState.subscriptions.filter(
          (row) => row.customerId === customer.id,
        );
        const laterAllowances = laterState.entitlements.filter(
          (row) => row.customerId === customer.id,
        );
        assert.lengthOf(laterAssignments, 3);
        assert.lengthOf(laterAllowances, 3);
        for (const assignment of beforeLaterDefault.subscriptions) {
          assert.deepStrictEqual(
            laterState.subscriptions.find((row) => row.id === assignment.id),
            assignment,
          );
        }
        for (const allowance of beforeLaterDefault.entitlements) {
          assert.deepStrictEqual(
            laterState.entitlements.find((row) => row.id === allowance.id),
            allowance,
          );
        }
        const newAssignment = laterAssignments.find(
          (row) => row.planVersionId === laterVersions[0]!.id,
        )!;
        assert.strictEqual(newAssignment.phase, "assigned");
        const newAllowance = laterAllowances.find(
          (row) => row.subscriptionId === newAssignment.id,
        )!;
        assert.strictEqual(newAllowance.limit, 20n);
        assert.strictEqual(newAllowance.baseConsumed, 0n);
        yield* upsert({ id: "setup-callback" });
        assert.lengthOf(notifications, 4);
        const repeated = yield* billingState(db);
        assert.deepStrictEqual(repeated.subscriptions, laterState.subscriptions);
        assert.deepStrictEqual(repeated.entitlements, laterState.entitlements);
      }),
  );

  // @lat: [[appEvents#Dispatch and failures]]
  // @lat: [[setupCustomer#Failure boundaries]]
  it.effect(
    "isolates setup callback rejection and notifies before a later provider synchronization failure",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const versions = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "default",
              group: "setup",
              isDefault: true,
              includes: [feature({ id: "setup-access", kind: "boolean" })()],
            }),
          ],
        });
        yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
        const order: string[] = [];
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "setup-sync-rejection",
          makeRequest: async (...args) => {
            const [, , path, method] = args;
            if (method === "POST" && path === "/v1/customers") {
              order.push("provider");
              const value = {
                error: {
                  type: "invalid_request_error",
                  code: "parameter_invalid_string",
                  message: "Injected Customer profile rejection.",
                },
              };
              return {
                getStatusCode: () => 400,
                getHeaders: () => ({}),
                getRawResponse: () => value,
                toJSON: async () => value,
                toStream: () => {
                  throw new Error("Unexpected stream.");
                },
              };
            }
            return transport.httpClient.makeRequest(...args);
          },
        };
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
          on: {
            "customer.updated": () => {
              order.push("named");
              return Promise.reject(new Error("Injected host callback rejection."));
            },
            "*": () => {
              order.push("catch-all");
            },
          },
        });
        const result = yield* Effect.result(
          runtime.effects.upsertCustomer({
            id: "setup-sync-failure",
            email: "accepted@example.com",
            upsertProviderCustomer: true,
          }),
        );
        assert.deepStrictEqual(order, ["named", "catch-all", "provider"]);
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.code, "INVALID_INPUT");
        const accepted = yield* billingState(db);
        const customer = accepted.customers.find((row) => row.customerId === "setup-sync-failure")!;
        assert.strictEqual(customer.email, "accepted@example.com");
        assert.lengthOf(
          accepted.subscriptions.filter((row) => row.customerId === customer.id),
          1,
        );
        assert.lengthOf(
          accepted.entitlements.filter((row) => row.customerId === customer.id),
          1,
        );
        yield* runtime.effects.upsertCustomer({ id: "setup-sync-failure" });
        assert.deepStrictEqual(order, ["named", "catch-all", "provider"]);
        assert.deepStrictEqual(yield* billingState(db), accepted);
      }),
  );

  // @lat: [[appEvents#Dispatch and failures]]
  it.effect(
    "preserves accepted setup when interrupted during a pending callback and does not synchronize",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const versions = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "interrupt-default",
              group: "setup",
              isDefault: true,
              includes: [feature({ id: "interrupt-access", kind: "boolean" })()],
            }),
          ],
        });
        yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
        const entered = yield* Deferred.make<void>();
        let releaseCallback!: () => void;
        const callback = new Promise<void>((resolve) => {
          releaseCallback = resolve;
        });
        yield* Effect.addFinalizer(() => Effect.sync(releaseCallback));
        let namedCalls = 0;
        let catchAllCalls = 0;
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
          on: {
            "customer.updated": () => {
              namedCalls++;
              Deferred.doneUnsafe(entered, Effect.void);
              return callback;
            },
            "*": () => {
              catchAllCalls++;
            },
          },
        });
        const host = yield* runtime.effects
          .upsertCustomer({
            id: "interrupted-setup",
            upsertProviderCustomer: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const accepted = yield* billingState(db);
        const customer = accepted.customers.find((row) => row.customerId === "interrupted-setup")!;
        assert.lengthOf(
          accepted.subscriptions.filter((row) => row.customerId === customer.id),
          1,
        );
        assert.lengthOf(
          accepted.entitlements.filter((row) => row.customerId === customer.id),
          1,
        );
        assert.isUndefined(host.pollUnsafe(), "Setup must await the pending callback.");
        assert.isTrue(transport.requests.every((request) => request.method === "GET"));
        yield* Fiber.interrupt(host);
        releaseCallback();
        yield* Effect.yieldNow;
        assert.strictEqual(namedCalls, 1);
        assert.strictEqual(catchAllCalls, 0);
        assert.deepStrictEqual(yield* billingState(db), accepted);
        assert.isTrue(transport.requests.every((request) => request.method === "GET"));
        yield* runtime.effects.upsertCustomer({ id: "interrupted-setup" });
        assert.strictEqual(namedCalls, 1);
        assert.strictEqual(catchAllCalls, 0);
        assert.deepStrictEqual(yield* billingState(db), accepted);
      }),
  );

  // @lat: [[appEvents#Dispatch and failures]]
  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect.each(["effect", "promise"] as const)(
    "drains the trusted named callback without cancelling the %s caller",
    (surface) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const versions = yield* retainCatalogVersions(db, app, {
          plans: [plan({ id: "free", includes: [feature({ id: "access", kind: "boolean" })()] })],
        });
        yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
        yield* upsertCustomer(
          db,
          app,
          { id: "callback-customer" },
          {
            occupiedPlanVersions: () => Effect.succeed([]),
            synchronize: () => Effect.die("Unexpected provider synchronization."),
            cleanUp: () => Effect.die("Unexpected provider cleanup."),
            deleteOwnedRecords: () => Effect.die("Unexpected provider deletion."),
          },
        );
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const entered = yield* Deferred.make<void>();
        let resolveCallback!: () => void;
        const callback = new Promise<void>((resolve) => {
          resolveCallback = resolve;
        });
        let namedCalls = 0;
        let catchAllCalls = 0;
        const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
          Scope.close(owned, Exit.void),
        );
        yield* Effect.addFinalizer(() => Effect.sync(resolveCallback));
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
          on: {
            "customer.updated": () => {
              namedCalls++;
              Deferred.doneUnsafe(entered, Effect.void);
              return callback;
            },
            "*": () => {
              catchAllCalls++;
            },
          },
        }).pipe(Scope.provide(scope));
        const input = {
          customerId: "callback-customer",
          planId: "free",
          requestKey: "shutdown-callback",
          successUrl: "/success",
          cancelUrl: "/cancel",
        };
        const operation =
          surface === "effect"
            ? runtime.effects.subscribe(input)
            : Effect.promise(() => runtime.promise.subscribe(input));
        const host = yield* operation.pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(entered);
        const accepted = yield* billingState(db);
        const customer = accepted.customers.find((row) => row.customerId === "callback-customer")!;
        assert.isTrue(accepted.subscriptions.some((row) => row.customerId === customer.id));
        assert.strictEqual(namedCalls, 1);
        assert.strictEqual(catchAllCalls, 0);
        const closing = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const refused = yield* runtime.effects
          .getCustomer({ id: "callback-customer" })
          .pipe(Effect.flip);
        assert.strictEqual(refused.code, "SERVICE_UNAVAILABLE");
        assert.isUndefined(closing.pollUnsafe(), "Disposal must wait for the admitted callback.");
        assert.isUndefined(
          host.pollUnsafe(),
          "Disposal must not finish the caller-owned callback.",
        );
        assert.strictEqual(catchAllCalls, 0);
        resolveCallback();
        const result = yield* Fiber.join(host);
        yield* Fiber.join(closing);
        assert.isTrue(Exit.isSuccess(result));
        if (Exit.isSuccess(result))
          assert.deepStrictEqual(result.value, {
            status: "accepted",
            paymentUrl: null,
            requiredAction: null,
          });
        assert.strictEqual(namedCalls, 1);
        assert.strictEqual(catchAllCalls, 1);
        assert.deepStrictEqual(yield* billingState(db), accepted);
      }),
  );

  // @lat: [[subscriptions#Scheduled activation]]
  it.effect(
    "waits for an active worker callback during disposal without repeating acceptance",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const transport = makeScheduledFreeTransport(seed);
        yield* TestClock.setTime(boundary);
        const entered = yield* Deferred.make<void>();
        let releaseCallback!: () => void;
        const callback = new Promise<void>((resolve) => {
          releaseCallback = resolve;
        });
        let namedCalls = 0;
        let catchAllCalls = 0;
        const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
          Effect.sync(releaseCallback).pipe(Effect.andThen(Scope.close(owned, Exit.void))),
        );
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
          on: {
            "customer.updated": () => {
              namedCalls++;
              Deferred.doneUnsafe(entered, Effect.void);
              return callback;
            },
            "*": () => {
              catchAllCalls++;
            },
          },
        }).pipe(Scope.provide(scope));
        assert.strictEqual(
          (yield* runtime.effects.handler(
            webhookRequest(
              transport.subscription,
              "customer.subscription.updated",
              seed.input.webhookIdentities.eventId,
            ),
          )).status,
          200,
        );
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(entered);
        const accepted = yield* billingState(db);
        assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("10 seconds");
          assert.isUndefined(closing.pollUnsafe(), "The active worker callback must finish.");
          assert.strictEqual(namedCalls, 1);
          assert.strictEqual(catchAllCalls, 0);
          assert.strictEqual(
            (yield* runtime.effects.handler(
              webhookRequest(
                transport.subscription,
                "customer.subscription.updated",
                seed.input.webhookIdentities.eventId,
              ),
            )).status,
            503,
          );
        }).pipe(Effect.ensuring(Effect.sync(releaseCallback)));
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(closing)));
        assert.strictEqual(namedCalls, 1);
        assert.strictEqual(catchAllCalls, 1);
        assert.deepStrictEqual(yield* billingState(db), accepted);
        assert.strictEqual(accepted.webhookEvents[0]!.attemptCount, 1);
      }),
  );

  // @lat: [[subscriptions#Scheduled activation]]
  it.effect(
    "recovers a signed Free activation after SQLite reopen without subscription reentry",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "synza-free-update-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const open = Effect.fnUntraced(function* () {
          const backend = yield* Effect.acquireRelease(
            Effect.sync(() => createJazz({ app, permissions, store: sqlite({ path: directory }) })),
            (value) => Effect.promise(() => value.close()),
          );
          yield* Effect.promise(() => backend.ready());
          return { backend, db: Jazz.fromDb(backend.db) };
        });
        const retained = yield* Effect.scoped(
          Effect.gen(function* () {
            const { db } = yield* open();
            const seed = yield* seedScheduledFree(db);
            yield* TestClock.setTime(boundary);
            const transport = makeScheduledFreeTransport(seed);
            const ingress = makeStripeWebhookIngress({
              db,
              tables: app,
              apiKey: "unused_test_key",
              signingSecret,
              destination: { accountId: "acct_local", livemode: false },
              stripeConfig: { httpClient: transport.httpClient },
            });
            assert.strictEqual(
              (yield* ingress(
                webhookRequest(
                  transport.subscription,
                  "customer.subscription.updated",
                  seed.input.webhookIdentities.eventId,
                ),
              )).status,
              200,
            );
            const before = yield* billingState(db);
            assert.strictEqual(before.webhookEvents[0]!.status, "pending");
            assert.isEmpty(transport.requests);
            return { seed, before };
          }),
        );
        const { backend, db } = yield* open();
        assert.deepStrictEqual(yield* billingState(db), retained.before);
        const transport = makeScheduledFreeTransport(retained.seed);
        const notified = yield* Deferred.make<void>();
        const notifications: string[] = [];
        const summaries: Array<readonly SubscriptionSummary[]> = [];
        const runtime = yield* createBilling({
          storage: backend,
          app,
          plans: [],
          plugins: [
            stripe({
              apiKey: "unused_test_key",
              signingSecret,
              stripeConfig: { httpClient: transport.httpClient },
            }),
          ],
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
          on: {
            "customer.updated": ({ payload }) => {
              notifications.push(payload.customerId);
              summaries.push(payload.subscriptions);
            },
            "*": ({ event }) => {
              notifications.push(event.payload.customerId);
              summaries.push(event.payload.subscriptions);
              Deferred.doneUnsafe(notified, Effect.void);
            },
          },
        });
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: retained.seed.input.webhookIdentities.eventId,
              }),
            )
            .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
        );
        yield* Deferred.await(notified);
        assert.deepStrictEqual(notifications, [retained.seed.customerId, retained.seed.customerId]);
        assert.deepStrictEqual(summaries[0], summaries[1]);
        assert.deepStrictEqual(
          summaries[0]!.map(({ planId, phase }) => ({ planId, phase })),
          [{ planId: "free", phase: "assigned" }],
        );
        const accepted = yield* billingState(db);
        const target = accepted.subscriptions.find(
          (row) => row.id === retained.seed.targetAssignmentId,
        )!;
        assert.strictEqual(target.phase, "assigned");
        assert.strictEqual(target.planVersionId, retained.seed.freeVersionId);
        assert.deepStrictEqual(target.effectiveAt, new Date(boundary));
        assert.strictEqual(
          accepted.subscriptions.find((row) => row.id === retained.seed.sourceAssignmentId)!.phase,
          "ended",
        );
        assert.lengthOf(
          accepted.entitlements.filter((row) => row.subscriptionId === target.id),
          2,
        );
        assert.deepStrictEqual(accepted.reportReceipts, retained.before.reportReceipts);
        assert.strictEqual(accepted.webhookEvents[0]!.id, retained.before.webhookEvents[0]!.id);
        assert.deepStrictEqual(
          accepted.webhookEvents[0]!.processingInput,
          retained.before.webhookEvents[0]!.processingInput,
        );
        assert.strictEqual(
          (yield* runtime.handler(
            webhookRequest(
              transport.subscription,
              "customer.subscription.updated",
              retained.seed.input.webhookIdentities.eventId,
            ),
          )).status,
          200,
        );
        assert.deepStrictEqual(yield* billingState(db), accepted);
        assert.lengthOf(notifications, 2);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect(
    "renews coverage and Allowances from a signed request without dispatch or subscribe reentry",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        yield* TestClock.setTime(boundary);
        const before = yield* billingState(db);
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          stripeConfig: { httpClient: transport.httpClient },
          signingSecret,
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
        });
        const invoice = {
          ...transport.invoice,
          lines: { object: "list", has_more: false, data: [transport.line] },
        };
        assert.strictEqual((yield* runtime.effects.handler(webhookRequest(invoice))).status, 200);
        yield* TestClock.adjust("1 second");
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: seed.input.webhookIdentities.eventId,
              }),
            )
            .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
        );
        const after = yield* billingState(db);
        const assignment = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        assert.deepStrictEqual(assignment.acceptedCoverage, [
          {
            startsAt: new Date(assignment.activationAcceptedAt!).toISOString(),
            endsAt: new Date(renewalEndsAt).toISOString(),
          },
        ]);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        assert.isNull(after.webhookEvents[0]!.claimId);
        assert.lengthOf(after.stripeInvoices, 1);
        assertRenewedAllowances(before, after, seed);
        assert.isTrue(transport.requests.every((request) => request.method === "GET"));
        const accepted = yield* billingState(db);
        assert.strictEqual((yield* runtime.effects.handler(webhookRequest(invoice))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), accepted);
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect(
    "preserves an unresolved completion claim and discovers its renewal after lease expiry",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        yield* TestClock.setTime(boundary);
        const before = yield* billingState(db);
        const claimed = yield* Deferred.make<Effect.Success<ReturnType<typeof billingState>>>();
        const completionAttempted = yield* Deferred.make<void>();
        const idle = yield* Queue.unbounded<void>();
        const clock = yield* Clock.Clock;
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforeInvoiceRead = () =>
          runWithServices(
            billingState(db).pipe(
              Effect.flatMap((state) => Deferred.succeed(claimed, state)),
              Effect.asVoid,
            ),
          );
        let injected = false;
        const pollingClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: Effect.fnUntraced(function* (duration) {
            const sleeping = yield* clock
              .sleep(duration)
              .pipe(Effect.forkChild({ startImmediately: true }));
            if (injected) yield* Queue.offer(idle, undefined);
            yield* Fiber.join(sleeping);
          }),
        };
        const uncertain: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (
                    !injected &&
                    Object.is(table, app.synza_stripe_webhook_event) &&
                    "status" in data &&
                    data.status === "processed"
                  ) {
                    injected = true;
                    yield* Deferred.succeed(completionAttempted, undefined);
                    // Fixed unknown-verdict double, not actual network loss: native
                    // rollback leaves the original claim and all billing evidence intact.
                    return yield* new JazzError({
                      operation: "serializableTransaction",
                      cause: new Error("Injected unknown completion acceptance verdict."),
                    });
                  }
                }),
              }),
            ),
        };
        const runtime = yield* startStripeBilling({
          db: uncertain,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
        }).pipe(Effect.provideService(Clock.Clock, pollingClock));
        const invoice = {
          ...transport.invoice,
          lines: { object: "list", has_more: false, data: [transport.line] },
        };
        assert.strictEqual((yield* runtime.effects.handler(webhookRequest(invoice))).status, 200);
        yield* TestClock.adjust("1 second");
        const original = yield* Deferred.await(claimed);
        yield* Deferred.await(completionAttempted);
        // Native reads can outlast a TestClock adjustment. Wait until classification
        // and discovery finish and the next polling sleep is registered.
        yield* Queue.take(idle);
        const retained = yield* billingState(db);
        assert.isTrue(injected);
        assert.lengthOf(retained.webhookEvents, 1);
        const unresolved = retained.webhookEvents[0]!;
        assert.strictEqual(unresolved.status, "processing");
        assert.isNotNull(unresolved.claimId);
        assert.isNotNull(unresolved.claimedAt);
        assert.strictEqual(unresolved.attemptCount, 1);
        assert.isNull(unresolved.processedAt);
        assert.isNull(unresolved.error);
        assert.isNull(unresolved.blockedReason);
        assert.deepStrictEqual(unresolved.processingInput, {
          ...seed.input,
          lines: [...seed.input.lines],
        });
        assert.deepStrictEqual(retained, original);
        assert.deepStrictEqual({ ...retained, webhookEvents: [] }, before);
        // Duplicate ingress checks admission before expiry, without replacing work.
        assert.strictEqual((yield* runtime.effects.handler(webhookRequest(invoice))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), retained);
        transport.beforeInvoiceRead = undefined;

        // No new request, explicit claim, or consumer dispatch drives recovery.
        yield* TestClock.adjust("60 seconds");
        // The poll woken during the jump may have read the pre-expiry time. Wait
        // for its native reads, then wake the poll that observes the expired lease.
        yield* Queue.take(idle);
        yield* TestClock.adjust("1 second");
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: seed.input.webhookIdentities.eventId,
              }),
            )
            .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
        );
        const after = yield* billingState(db);
        assert.lengthOf(after.webhookEvents, 1);
        const completed = after.webhookEvents[0]!;
        assert.strictEqual(completed.id, unresolved.id);
        assert.strictEqual(completed.eventId, unresolved.eventId);
        assert.deepStrictEqual(completed.processingInput, unresolved.processingInput);
        assert.deepStrictEqual(completed.receivedAt, unresolved.receivedAt);
        assert.deepStrictEqual(completed.recordedAt, unresolved.recordedAt);
        assert.strictEqual(completed.attemptCount, 2);
        assert.isNull(completed.claimId);
        assert.isNull(completed.claimedAt);
        assert.isNotNull(completed.processedAt);
        assert.isNull(completed.error);
        assert.isNull(completed.blockedReason);
        const assignment = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        assert.deepStrictEqual(assignment.acceptedCoverage, [
          {
            startsAt: new Date(assignment.activationAcceptedAt!).toISOString(),
            endsAt: new Date(renewalEndsAt).toISOString(),
          },
        ]);
        assertRenewedAllowances(before, after, seed);
        assert.lengthOf(after.entitlements, before.entitlements.length);
        assert.deepStrictEqual(
          after.entitlements.filter((row) => row.subscriptionId !== seed.sourceAssignmentId),
          before.entitlements.filter((row) => row.subscriptionId !== seed.sourceAssignmentId),
        );
        assert.deepStrictEqual(
          after.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
          before.subscriptions.filter((row) => row.id !== seed.sourceAssignmentId),
        );
        assert.lengthOf(after.stripeInvoices, 1);
        assert.strictEqual(after.stripeInvoices[0]!.invoiceId, seed.input.invoiceId);
        assert.strictEqual(after.stripeInvoices[0]!.customerId, seed.customerRowId);
        assert.strictEqual(after.stripeInvoices[0]!.amountPaid, 2000n);
        assert.deepStrictEqual(after.stripeInvoices[0]!.lineEvidence, [
          {
            lineId: "il_renewal",
            operationId: seed.sourceOperationId,
            assignmentId: seed.sourceAssignmentId,
            subscriptionId: seed.subscriptionId,
            subscriptionItemId: seed.subscriptionItemId,
            priceId: seed.stripePriceId,
            periodStartsAt: new Date(boundary).toISOString(),
            periodEndsAt: new Date(renewalEndsAt).toISOString(),
            proration: false,
          },
        ]);
        assert.deepStrictEqual(
          after.customers,
          before.customers.map((customer) =>
            customer.id === seed.customerRowId
              ? {
                  ...customer,
                  billingSequence: customer.billingSequence + 1n,
                  updatedAt: completed.processedAt,
                }
              : customer,
          ),
        );
        assert.deepStrictEqual(
          {
            ...after,
            customers: before.customers,
            subscriptions: before.subscriptions,
            entitlements: before.entitlements,
            stripeInvoices: before.stripeInvoices,
            webhookEvents: before.webhookEvents,
          },
          before,
        );
        assert.isTrue(transport.requests.every((request) => request.method === "GET"));
        const reads = transport.requests.length;
        yield* Queue.take(idle);
        yield* TestClock.adjust("60 seconds");
        yield* Queue.take(idle);
        assert.deepStrictEqual(yield* billingState(db), after);
        assert.strictEqual(transport.requests.length, reads);
      }),
  );

  it.effect("discovers a signed receipt after reopening SQLite before any new request", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-renewal-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const open = Effect.fnUntraced(function* () {
        const backend = yield* Effect.acquireRelease(
          Effect.sync(() => createJazz({ app, permissions, store: sqlite({ path: directory }) })),
          (value) => Effect.promise(() => value.close()),
        );
        yield* Effect.promise(() => backend.ready());
        return Jazz.fromDb(backend.db);
      });
      const retained = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open();
          const seed = yield* seedInvoicePaid(db);
          const transport = makeInvoicePaidTransport(seed);
          yield* TestClock.setTime(boundary);
          const ingress = makeStripeWebhookIngress({
            db,
            tables: app,
            apiKey: "unused_test_key",
            signingSecret,
            destination: { accountId: "acct_local", livemode: false },
            stripeConfig: { httpClient: transport.httpClient },
          });
          const response = yield* ingress(
            webhookRequest({
              ...transport.invoice,
              lines: { object: "list", has_more: false, data: [transport.line] },
            }),
          );
          assert.strictEqual(response.status, 200);
          const before = yield* billingState(db);
          assert.strictEqual(before.webhookEvents[0]!.status, "pending");
          return { seed, before };
        }),
      );
      const db = yield* open();
      const transport = makeInvoicePaidTransport(retained.seed);
      const reopened = yield* billingState(db);
      assert.deepStrictEqual(reopened, retained.before);
      yield* startStripeBilling({
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        stripeConfig: { httpClient: transport.httpClient },
        returnUrlBase: "https://app.example",
        approvedReturnOrigins: ["https://app.example"],
      });
      yield* Stream.runHead(
        db
          .stream(
            app.synza_stripe_webhook_event.where({
              eventId: retained.seed.input.webhookIdentities.eventId,
            }),
          )
          .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
      );
      const after = yield* billingState(db);
      const assignment = after.subscriptions.find(
        (row) => row.id === retained.seed.sourceAssignmentId,
      )!;
      assert.deepStrictEqual(assignment.acceptedCoverage, [
        {
          startsAt: new Date(assignment.activationAcceptedAt!).toISOString(),
          endsAt: new Date(renewalEndsAt).toISOString(),
        },
      ]);
      assert.strictEqual(after.webhookEvents[0]!.attemptCount, 1);
      assert.lengthOf(after.stripeInvoices, 1);
      assertRenewedAllowances(retained.before, after, retained.seed);
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("closes admission during discovery recovery without closing borrowed storage", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      let failReads = false;
      const discoveryFailed = yield* Deferred.make<void>();
      const failing: JazzDb = {
        ...db,
        all: (query, options) =>
          failReads
            ? Deferred.succeed(discoveryFailed, undefined).pipe(
                Effect.andThen(
                  Effect.fail(new JazzError({ operation: "all", cause: "discovery unavailable" })),
                ),
              )
            : db.all(query, options),
      };
      const runtime = yield* startStripeBilling({
        db: failing,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        stripeConfig: { httpClient: transport.httpClient },
        returnUrlBase: "https://app.example",
        approvedReturnOrigins: ["https://app.example"],
      });
      failReads = true;
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(discoveryFailed);
      yield* Effect.yieldNow;
      assert.strictEqual(
        (yield* runtime.effects.handler(webhookRequest(transport.invoice))).status,
        503,
      );
      const error = yield* Effect.flip(
        runtime.effects.subscribe({
          customerId: "unused",
          planId: "unused",
          successUrl: "/success",
          cancelUrl: "/cancel",
        }),
      );
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.orderBy("id")));
    }),
  );

  it.effect("waits for active verification on scope closure and preserves accepted work", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      yield* TestClock.setTime(boundary);
      const verifying = yield* Deferred.make<void>();
      let releaseVerification!: () => void;
      const verification = new Promise<void>((resolve) => {
        releaseVerification = resolve;
      });
      yield* Effect.addFinalizer(() => Effect.sync(releaseVerification));
      transport.beforeInvoiceRead = async () => {
        Deferred.doneUnsafe(verifying, Effect.void);
        await verification;
      };
      const scope = yield* Scope.make();
      const runtime = yield* startStripeBilling({
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        stripeConfig: { httpClient: transport.httpClient },
        returnUrlBase: "https://app.example",
        approvedReturnOrigins: ["https://app.example"],
      }).pipe(Scope.provide(scope));
      const before = yield* billingState(db);
      assert.strictEqual(
        (yield* runtime.effects.handler(
          webhookRequest({
            ...transport.invoice,
            lines: { object: "list", has_more: false, data: [transport.line] },
          }),
        )).status,
        200,
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(verifying);
      const waitingEventId = "evt_waiting_during_shutdown";
      assert.strictEqual(
        (yield* runtime.effects.handler(
          webhookRequest(
            {
              ...transport.invoice,
              lines: { object: "list", has_more: false, data: [transport.line] },
            },
            "invoice.paid",
            waitingEventId,
          ),
        )).status,
        200,
      );
      const waitingBeforeStop = (yield* db.all(
        app.synza_stripe_webhook_event.where({
          eventId: waitingEventId,
        }),
      ))[0]!;
      assert.strictEqual(waitingBeforeStop.status, "pending");
      assert.strictEqual(waitingBeforeStop.attemptCount, 0);
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Effect.yieldNow;
        assert.isUndefined(closing.pollUnsafe(), "The active worker verification must finish.");
        assert.strictEqual(
          (yield* runtime.effects.handler(webhookRequest(transport.invoice))).status,
          503,
        );
      }).pipe(Effect.ensuring(Effect.sync(releaseVerification)));
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(closing)));
      const after = yield* billingState(db);
      const completed = after.webhookEvents.find(
        (row) => row.eventId === seed.input.webhookIdentities.eventId,
      )!;
      assert.strictEqual(completed.status, "processed");
      assert.strictEqual(completed.attemptCount, 1);
      assert.isNotNull(completed.processedAt);
      const waitingAfterStop = after.webhookEvents.find((row) => row.eventId === waitingEventId)!;
      assert.deepStrictEqual(waitingAfterStop, waitingBeforeStop);
      assert.strictEqual(waitingAfterStop.status, "pending");
      assert.strictEqual(waitingAfterStop.attemptCount, 0);
      assertRenewedAllowances(before, after, seed);
      assert.lengthOf(after.stripeInvoices, 1);
    }),
  );

  it.effect("waits for protected acceptance during disposal without replay", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      yield* TestClock.setTime(boundary);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
      let blockCompletion = false;
      const resistant: JazzDb = {
        ...db,
        serializableTransaction: (body) => {
          const block = blockCompletion;
          blockCompletion = false;
          const transaction = db.serializableTransaction((tx) =>
            block
              ? Effect.uninterruptible(
                  Effect.gen(function* () {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(release);
                    return yield* body(tx);
                  }),
                )
              : body(tx),
          );
          return block
            ? transaction.pipe(Effect.onExit(() => Deferred.succeed(finished, undefined)))
            : transaction;
        },
      };
      transport.beforeInvoiceRead = async () => {
        blockCompletion = true;
      };
      const scope = yield* Scope.make();
      const runtime = yield* startStripeBilling({
        db: resistant,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        stripeConfig: { httpClient: transport.httpClient },
        returnUrlBase: "https://app.example",
        approvedReturnOrigins: ["https://app.example"],
      }).pipe(Scope.provide(scope));
      const before = yield* billingState(db);
      assert.strictEqual(
        (yield* runtime.effects.handler(
          webhookRequest({
            ...transport.invoice,
            lines: { object: "list", has_more: false, data: [transport.line] },
          }),
        )).status,
        200,
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(entered);
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("10 seconds");
        assert.isUndefined(closing.pollUnsafe(), "Disposal must await protected acceptance.");
        const retained = yield* billingState(db);
        assert.deepStrictEqual(retained.subscriptions, before.subscriptions);
        assert.deepStrictEqual(retained.entitlements, before.entitlements);
        assert.isEmpty(retained.stripeInvoices);
        assert.strictEqual(retained.webhookEvents[0]!.status, "processing");
        assert.isNull(retained.webhookEvents[0]!.processedAt);
        assert.strictEqual(
          (yield* runtime.effects.handler(webhookRequest(transport.invoice))).status,
          503,
        );
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Deferred.await(finished);
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(closing)));
      const accepted = yield* billingState(db);
      assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
      assert.strictEqual(accepted.webhookEvents[0]!.attemptCount, 1);
      assert.lengthOf(accepted.stripeInvoices, 1);
      assertRenewedAllowances(before, accepted, seed);
    }),
  );
});
