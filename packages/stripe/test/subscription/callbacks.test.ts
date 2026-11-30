import { randomUUID } from "node:crypto";

import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza";
import type { BillingReads } from "synza/billing";
import {
  acceptReadyVersions,
  billingTransaction,
  retainCatalogVersions,
  SynzaError,
  upsertCustomer,
} from "synza/effect";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "synza/subscription";

import { makeBillingReads } from "#billing/billing.read.ts";
import { stripeCustomerProvider } from "#customer/customer.binding.ts";
import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { makePurchaseIntegration } from "#subscription/purchase.binding.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { bindSynzaOperations } from "#test/synza/synza.binding.ts";
import { startSynzaRuntime } from "#test/synza/synza.runtime.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  seedScheduledFree,
  makeScheduledFreeTransport,
  boundary,
} from "../fixtures/scheduledFree.fixture.ts";

const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.die("Unexpected provider synchronization."),
  cleanUp: () => Effect.die("Unexpected provider cleanup."),
  deleteOwnedRecords: () => Effect.die("Unexpected provider deletion."),
};
const seed = Effect.fnUntraced(function* () {
  const db = yield* openWebhookStore();
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [plan({ id: "free", includes: [feature({ id: "access", kind: "boolean" })()] })],
  });
  yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
  yield* upsertCustomer(db, app, { id: "original-customer" }, provider);
  return db;
});
const request = () => ({
  customerId: "original-customer",
  planId: "free",
  requestKey: "callback-selection",
  successUrl: "/success",
  cancelUrl: "/cancel",
});
const options = (db: JazzDb, on: SubscriptionCallbacks) => ({
  db,
  tables: app,
  apiKey: "sk_test_unused",
  approvedReturnOrigins: ["https://app.example"],
  returnUrlBase: "https://app.example",
  on,
});
const bind = Effect.fnUntraced(function* (
  db: JazzDb,
  on: SubscriptionCallbacks,
  reads: BillingReads = makeBillingReads(app),
) {
  const stop = yield* Deferred.make<void>();
  const runtime = yield* startSynzaRuntime({
    run: Deferred.await(stop),
    ready: Effect.void,
    stop: () => {
      Deferred.doneUnsafe(stop, Effect.void);
    },
  });
  const dependencies = { db, tables: app, apiKey: "sk_test_unused" };
  return bindSynzaOperations({
    context: { db, tables: app },
    integration: {
      billingReads: reads,
      createCustomerPortalSession: () => Effect.die("Unexpected portal session."),
      customerProvider: stripeCustomerProvider(dependencies),
      purchaseIntegration: makePurchaseIntegration(dependencies),
    },
    approvedReturnOrigins: ["https://app.example"],
    returnUrlBase: "https://app.example",
    on,
    runtime,
    handler: () => Effect.succeed(new Response(null, { status: 404 })),
  });
});

// @lat: [[appEvents#Dispatch and failures]]
it.live.each(["direct", "effect", "promise"] as const)(
  "%s notifies the validated Customer when the caller mutates its request during acceptance",
  (surface) =>
    Effect.gen(function* () {
      const db = yield* seed();
      const request = {
        customerId: "original-customer",
        planId: "free",
        requestKey: "callback-snapshot",
        successUrl: "https://app.example/success",
        cancelUrl: "https://app.example/cancel",
      };
      const changingDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body(tx).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  request.customerId = "mutated-customer";
                }),
              ),
            ),
          ),
      };
      const notified: string[] = [];
      const on = {
        "customer.updated": ({ payload }) => {
          notified.push(payload.customerId);
        },
      } satisfies SubscriptionCallbacks;
      const billing = surface === "direct" ? undefined : yield* bind(changingDb, on);
      const result = yield* billing === undefined
        ? subscribe(options(changingDb, on), request)
        : surface === "effect"
          ? billing.effects.subscribe(request)
          : Effect.promise(() => billing.promise.subscribe(request));
      assert.strictEqual(result.status, "accepted");
      assert.strictEqual(request.customerId, "mutated-customer");
      assert.deepStrictEqual(notified, ["original-customer"]);
      const state = yield* billingState(db);
      assert.strictEqual(state.customers[0]!.customerId, "original-customer");
      assert.strictEqual(state.subscriptions[0]!.customerId, state.customers[0]!.id);
    }),
);

// @lat: [[appEvents#Trigger scope]]
it.live.each(["direct", "effect", "promise"] as const)(
  "%s dispatches once after Free acceptance and not after no-op or replay",
  (surface) =>
    Effect.gen(function* () {
      const db = yield* seed();
      const notifications: string[] = [];
      const payloads: unknown[] = [];
      const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
      const on = {
        "customer.updated": async ({ payload }) => {
          const state = await runWithServices(billingState(db));
          assert.lengthOf(state.subscriptions, 1);
          assert.lengthOf(state.entitlements, 1);
          payloads.push(payload);
          notifications.push(`named:${payload.customerId}`);
        },
        "*": ({ event }) => {
          assert.strictEqual(event.name, "customer.updated");
          payloads.push(event.payload);
          notifications.push(`all:${event.payload.customerId}`);
        },
      } satisfies SubscriptionCallbacks;
      const billing = surface === "direct" ? undefined : yield* bind(db, on);
      const select = (input: ReturnType<typeof request>) =>
        billing === undefined
          ? subscribe(options(db, on), input)
          : surface === "effect"
            ? billing.effects.subscribe(input)
            : Effect.promise(() => billing.promise.subscribe(input));
      const input = request();
      const result = yield* select(input);
      assert.deepStrictEqual(result, {
        status: "accepted",
        paymentUrl: null,
        requiredAction: null,
      });
      assert.deepStrictEqual(yield* select({ ...input, requestKey: "no-op" }), result);
      const beforeReplay = yield* billingState(db);
      assert.deepStrictEqual(yield* select(input), result);
      assert.deepStrictEqual(yield* billingState(db), beforeReplay);
      assert.deepStrictEqual(notifications, ["named:original-customer", "all:original-customer"]);
      assert.deepStrictEqual(
        payloads,
        [0, 1].map(() => ({
          customerId: "original-customer",
          subscriptions: [
            {
              planId: "free",
              phase: "assigned",
              scheduledFor: null,
              billingStatus: null,
              currentPeriodStart: null,
              currentPeriodEnd: null,
              cancelAtPeriodEnd: null,
            },
          ],
        })),
      );
      assert.isEmpty(beforeReplay.stripeCustomers);
      assert.isEmpty(beforeReplay.stripeInvoices);
    }),
);

// @lat: [[appEvents#Registration and payload]]
it.live("skips absent handlers and missing Customers without inventing empty state", () =>
  Effect.gen(function* () {
    const db = yield* seed();
    const reads = makeBillingReads(app);
    const payloads: unknown[] = [];
    let unexpectedReads = 0;
    const on: SubscriptionCallbacks = {
      "customer.updated": ({ payload }) => {
        payloads.push(payload);
      },
    };
    yield* notifySubscriptionChange(
      {
        db: {
          ...db,
          serializableTransaction: () => {
            unexpectedReads++;
            return Effect.die("Unexpected enrichment.");
          },
        },
        tables: app,
        reads,
      },
      "original-customer",
    );
    assert.strictEqual(unexpectedReads, 0);
    yield* notifySubscriptionChange({ db, tables: app, reads, on }, "missing-customer");
    assert.isEmpty(payloads);
    yield* notifySubscriptionChange({ db, tables: app, reads, on }, "original-customer");
    assert.deepStrictEqual(payloads, [{ customerId: "original-customer", subscriptions: [] }]);
    yield* subscribe(options(db, {}), request());
    const customer = (yield* billingState(db)).customers[0]!;
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_customers, customer.id, { removalId: randomUUID() }),
    );
    const before = yield* billingState(db);
    yield* notifySubscriptionChange({ db, tables: app, reads, on }, "original-customer");
    assert.deepStrictEqual(payloads[1], {
      customerId: "original-customer",
      subscriptions: [
        {
          planId: "free",
          phase: "assigned",
          scheduledFor: null,
          billingStatus: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: null,
        },
      ],
    });
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

// @lat: [[appEvents#Registration and payload]]
it.effect("loads one shared payload without renewing expired allowances or calling Stripe", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(100_000);
    const db = yield* seed();
    const versions = yield* retainCatalogVersions(db, app, {
      plans: [
        plan({
          id: "metered",
          includes: [
            feature({ id: "messages", kind: "metered", unit: "message" })({
              limit: 10,
              reset: "year",
            }),
          ],
        }),
      ],
    });
    yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
    yield* subscribe(options(db, {}), { ...request(), planId: "metered" });
    yield* TestClock.adjust("400 days");
    const before = yield* billingState(db);
    let loads = 0;
    const localReads = makeBillingReads(app);
    const payloads: unknown[] = [];
    yield* notifySubscriptionChange(
      {
        db,
        tables: app,
        reads: {
          subscriptions: (...args) => {
            loads++;
            return localReads.subscriptions(...args);
          },
        },
        on: {
          "customer.updated": ({ payload }) => {
            payloads.push(payload);
          },
          "*": ({ event }) => {
            payloads.push(event.payload);
          },
        },
      },
      "original-customer",
    );
    assert.strictEqual(loads, 1);
    assert.deepStrictEqual(
      payloads,
      [0, 1].map(() => ({
        customerId: "original-customer",
        subscriptions: [
          {
            planId: "metered",
            phase: "assigned",
            scheduledFor: null,
            billingStatus: null,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: null,
          },
        ],
      })),
    );
    assert.strictEqual(payloads[0], payloads[1]);
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

// @lat: [[appEvents#Registration and payload]]
it.live("includes later accepted changes read after the triggering acceptance", () =>
  Effect.gen(function* () {
    const db = yield* seed();
    const versions = yield* retainCatalogVersions(db, app, {
      plans: [
        plan({
          id: "later",
          includes: [feature({ id: "later-access", kind: "boolean" })()],
        }),
      ],
    });
    yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
    let laterAccepted = false;
    const concurrent: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if (laterAccepted || (yield* db.all(app.synza_subscriptions)).length === 0) return;
              laterAccepted = true;
              yield* subscribe(options(db, {}), {
                ...request(),
                planId: "later",
                requestKey: "later-selection",
              }).pipe(Effect.orDie);
            }),
          ),
        ),
    };
    const plans: string[][] = [];
    const billing = yield* bind(concurrent, {
      "customer.updated": ({ payload }) => {
        plans.push(payload.subscriptions.map(({ planId }) => planId));
      },
    });
    const result = yield* billing.effects.subscribe(request());
    assert.strictEqual(result.status, "accepted");
    assert.isTrue(laterAccepted);
    assert.lengthOf(plans, 1);
    assert.sameMembers(plans[0]!, ["free", "later"]);
  }),
);

// @lat: [[appEvents#Dispatch and failures]]
it.live.each(["failure", "defect"] as const)(
  "skips enrichment %s without failing accepted billing or retrying notification",
  (kind) =>
    Effect.gen(function* () {
      const db = yield* seed();
      const messages: unknown[] = [];
      const logger = Logger.make((entry) => {
        messages.push(entry.message);
      });
      let loads = 0;
      let notifications = 0;
      const billing = yield* bind(
        db,
        {
          "customer.updated": () => {
            notifications++;
          },
          "*": () => {
            notifications++;
          },
        },
        {
          ...makeBillingReads(app),
          subscriptions: () => {
            loads++;
            return kind === "failure"
              ? Effect.fail(new SynzaError({ code: "INTERNAL_ERROR", message: "private payload" }))
              : Effect.die("private payload");
          },
        },
      );
      const input = request();
      const result = yield* billing.effects
        .subscribe(input)
        .pipe(Effect.provide(Logger.layer([logger])));
      assert.strictEqual(result.status, "accepted");
      const accepted = yield* billingState(db);
      assert.lengthOf(accepted.subscriptions, 1);
      assert.strictEqual(notifications, 0);
      assert.deepStrictEqual(messages, [["Subscription callback data could not be loaded."]]);
      assert.notInclude(JSON.stringify(messages), "private payload");
      assert.deepStrictEqual(yield* billing.effects.subscribe(input), result);
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(loads, 1);
    }),
);

// @lat: [[appEvents#Dispatch and failures]]
it.effect(
  "keeps webhook completion accepted when enrichment fails and does not replay delivery",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* TestClock.setTime(boundary);
      const transport = makeScheduledFreeTransport(seed);
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
      const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
      assert.isNotNull(claim);
      if (!claim) return;
      let completed = false;
      let failures = 0;
      let notifications = 0;
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) => {
          if (completed) {
            failures++;
            return Effect.fail(new JazzError({ operation: "all", cause: "private payload" }));
          }
          return db.serializableTransaction(body).pipe(
            Effect.tap(() =>
              db.all(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId })).pipe(
                Effect.tap((rows) =>
                  Effect.sync(() => {
                    completed = rows[0]?.status === "processed";
                  }),
                ),
              ),
            ),
          );
        },
      };
      const on = {
        "customer.updated": () => {
          notifications++;
        },
        "*": () => {
          notifications++;
        },
      };
      const configured = {
        db: failing,
        tables: app,
        apiKey: "unused_test_key",
        on,
        stripeConfig: { httpClient: transport.httpClient },
      };
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(configured, claim), {
        changed: true,
      });
      assert.strictEqual(failures, 1);
      assert.strictEqual(notifications, 0);
      const accepted = yield* billingState(db);
      assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
      assert.strictEqual(accepted.webhookEvents[0]!.attemptCount, 1);
      const target = accepted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
      assert.strictEqual(target.customerId, seed.customerRowId);
      assert.strictEqual(target.planVersionId, seed.freeVersionId);
      assert.strictEqual(target.phase, "assigned");
      assert.deepStrictEqual(target.effectiveAt, new Date(boundary));
      const source = accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
      assert.strictEqual(source.phase, "ended");
      assert.deepStrictEqual(source.endedAt, new Date(boundary));
      const operation = accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.strictEqual(operation.outcome, "accepted");
      assert.strictEqual(operation.resultAssignmentId, seed.targetAssignmentId);
      assert.lengthOf(
        accepted.entitlements.filter((row) => row.subscriptionId === target.id),
        2,
      );
      const requests = [...transport.requests];
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate({ ...configured, db }, claim), {
        changed: false,
      });
      assert.strictEqual(notifications, 0);
      assert.deepStrictEqual(transport.requests, requests);
      assert.deepStrictEqual(yield* billingState(db), accepted);
    }),
);

// @lat: [[appEvents#Dispatch and failures]]
it.effect.each(["interruption", "mixed"] as const)(
  "preserves enrichment %s after acceptance without dispatch",
  (kind) =>
    Effect.gen(function* () {
      const db = yield* seed();
      let notifications = 0;
      const messages: unknown[] = [];
      const billing = yield* bind(
        db,
        {
          "customer.updated": () => {
            notifications++;
          },
          "*": () => {
            notifications++;
          },
        },
        {
          ...makeBillingReads(app),
          subscriptions: () =>
            kind === "interruption"
              ? Effect.interrupt
              : Effect.failCause(
                  Cause.combine(
                    Cause.fail(
                      new SynzaError({ code: "INTERNAL_ERROR", message: "private payload" }),
                    ),
                    Cause.interrupt(),
                  ),
                ),
        },
      );
      const result = yield* billing.effects.subscribe(request()).pipe(
        Effect.exit,
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => {
              messages.push(entry.message);
            }),
          ]),
        ),
      );
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterrupts(result.cause));
      assert.strictEqual(notifications, 0);
      assert.isEmpty(messages);
      assert.lengthOf((yield* billingState(db)).subscriptions, 1);
    }),
);

// @lat: [[appEvents#Dispatch and failures]]
it.live.each(["effect", "promise"] as const)(
  "%s isolates callback rejection from accepted billing and catch-all dispatch",
  (surface) =>
    Effect.gen(function* () {
      const db = yield* seed();
      const notifications: string[] = [];
      const logs: unknown[] = [];
      const logger = Logger.make((entry) => {
        logs.push({ message: entry.message, reasons: entry.cause.reasons });
      });
      const billing = yield* bind(db, {
        "customer.updated": async () => {
          notifications.push("named");
          throw new Error("secret-customer-provider-payload");
        },
        "*": () => {
          notifications.push("all");
        },
      });
      const result = yield* surface === "effect"
        ? billing.effects.subscribe(request()).pipe(Effect.provide(Logger.layer([logger])))
        : Effect.promise(() => billing.promise.subscribe(request()));
      assert.strictEqual(result.status, "accepted");
      assert.deepStrictEqual(notifications, ["named", "all"]);
      const state = yield* billingState(db);
      assert.lengthOf(state.subscriptions, 1);
      assert.lengthOf(state.entitlements, 1);
      if (surface === "effect") {
        assert.lengthOf(logs, 1);
        assert.include(JSON.stringify(logs), "Subscription callback failed.");
        assert.notInclude(JSON.stringify(logs), "secret-customer-provider-payload");
      }
    }),
);

// @lat: [[appEvents#Dispatch and failures]]
it.live(
  "caller cancellation during a configured callback keeps acceptance and does not replay delivery",
  () =>
    Effect.gen(function* () {
      const db = yield* seed();
      const entered = yield* Deferred.make<void>();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      yield* Effect.addFinalizer(() => Effect.sync(release));
      let notifications = 0;
      const billing = yield* bind(db, {
        "customer.updated": () => {
          notifications++;
          Deferred.doneUnsafe(entered, Effect.void);
          return pending;
        },
      });
      const input = request();
      const caller = yield* billing.effects.subscribe(input).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const accepted = yield* billingState(db);
      assert.lengthOf(accepted.subscriptions, 1);
      assert.lengthOf(accepted.entitlements, 1);
      assert.isUndefined(caller.pollUnsafe(), "The call awaits its callback.");
      yield* Fiber.interrupt(caller);
      const replay = yield* billing.effects.subscribe(input);
      assert.strictEqual(replay.status, "accepted");
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(notifications, 1);
      release();
    }),
);

// @lat: [[storage#Jazz transaction acceptance]]
// @lat: [[appEvents#Trigger scope]]
it.live.each(["direct", "effect", "promise"] as const)(
  "%s preserves uncertain acceptance encoding and replays without another callback",
  (surface) =>
    Effect.gen(function* () {
      const db = yield* seed();
      const uncertain: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.andThen(
              Effect.fail(
                new JazzError({
                  operation: "serializableTransaction",
                  cause: new Error("secret-lost-authority-verdict"),
                }),
              ),
            ),
          ),
      };
      let notifications = 0;
      const on = {
        "customer.updated": () => {
          notifications++;
        },
      } satisfies SubscriptionCallbacks;
      const billing = surface === "direct" ? undefined : yield* bind(uncertain, on);
      const input = request();
      const result = yield* Effect.result(
        billing === undefined
          ? subscribe(options(uncertain, on), input)
          : surface === "effect"
            ? billing.effects.subscribe(input)
            : Effect.tryPromise({
                try: () => billing.promise.subscribe(input),
                catch: (error) => {
                  if (error instanceof SynzaError) return error;
                  throw error;
                },
              }),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert(result.failure instanceof SynzaError);
        const error = result.failure;
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.strictEqual(
          error.message,
          "The billing store did not confirm the subscription change.",
        );
      }
      assert.strictEqual(notifications, 0);
      const accepted = yield* billingState(db);
      assert.lengthOf(accepted.subscriptions, 1);
      assert.lengthOf(accepted.entitlements, 1);
      const confirmed = surface === "direct" ? undefined : yield* bind(db, on);
      assert.deepStrictEqual(
        yield* confirmed === undefined
          ? subscribe(options(db, on), input)
          : surface === "effect"
            ? confirmed.effects.subscribe(input)
            : Effect.promise(() => confirmed.promise.subscribe(input)),
        { status: "accepted", paymentUrl: null, requiredAction: null },
      );
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(notifications, 0);
    }),
);
