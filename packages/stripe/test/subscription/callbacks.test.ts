import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Logger } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import { SynzaError } from "synza/effect";
import { feature, plan } from "synza";
import { acceptReadyVersions, retainCatalogVersions, upsertCustomer } from "synza/effect";
import { subscribe } from "../../src/subscription/subscribe.command.ts";
import { bindStripeIntegration } from "../../src/setup/stripe.binding.ts";
import { bindSynzaOperations } from "../../../synza/src/setup/createSynza.ts";
import { startSynzaRuntime } from "../../../synza/src/setup/synza.runtime.ts";
import type { SubscriptionCallbacks } from "../../../synza/src/subscription/callbacks.service.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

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
const bind = Effect.fnUntraced(function* (db: JazzDb, on: SubscriptionCallbacks) {
  const stop = yield* Deferred.make<void>();
  const runtime = yield* startSynzaRuntime({
    run: Deferred.await(stop),
    ready: Effect.void,
    stop: () => { Deferred.doneUnsafe(stop, Effect.void); },
  });
  return bindSynzaOperations({
    context: { db, tables: app },
    integration: bindStripeIntegration({ db, tables: app, apiKey: "sk_test_unused" }),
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
      const db = yield* openWebhookStore();
      const versions = yield* retainCatalogVersions(db, app, {
        plans: [plan({ id: "free", includes: [feature({ id: "access", kind: "boolean" })()] })],
      });
      yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
      yield* upsertCustomer(
        db,
        app,
        { id: "original-customer" },
        {
          occupiedPlanVersions: () => Effect.succeed([]),
          synchronize: () => Effect.die("Unexpected provider synchronization."),
          cleanUp: () => Effect.die("Unexpected provider cleanup."),
          deleteOwnedRecords: () => Effect.die("Unexpected provider deletion."),
        },
      );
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
      const billing = yield* bind(changingDb, on);
      const result = yield* surface === "direct"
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
  (surface) => Effect.gen(function* () {
    const db = yield* seed();
    const notifications: string[] = [];
    const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
    const on = {
      "customer.updated": async ({ payload }) => {
        const state = await runWithServices(billingState(db));
        assert.lengthOf(state.subscriptions, 1);
        assert.lengthOf(state.entitlements, 1);
        notifications.push(`named:${payload.customerId}`);
      },
      "*": ({ event }) => {
        assert.strictEqual(event.name, "customer.updated");
        notifications.push(`all:${event.payload.customerId}`);
      },
    } satisfies SubscriptionCallbacks;
    const billing = yield* bind(db, on);
    const select = (input: ReturnType<typeof request>) =>
      surface === "direct" ? subscribe(options(db, on), input)
      : surface === "effect" ? billing.effects.subscribe(input)
      : Effect.promise(() => billing.promise.subscribe(input));
    const input = request();
    const result = yield* select(input);
    assert.deepStrictEqual(result, { status: "accepted", paymentUrl: null, requiredAction: null });
    assert.deepStrictEqual(yield* select({ ...input, requestKey: "no-op" }), result);
    const beforeReplay = yield* billingState(db);
    assert.deepStrictEqual(yield* select(input), result);
    assert.deepStrictEqual(yield* billingState(db), beforeReplay);
    assert.deepStrictEqual(notifications, ["named:original-customer", "all:original-customer"]);
    assert.isEmpty(beforeReplay.stripeCustomers);
    assert.isEmpty(beforeReplay.stripeInvoices);
  }),
);

// @lat: [[appEvents#Dispatch and failures]]
it.live.each(["effect", "promise"] as const)(
  "%s isolates callback rejection from accepted billing and catch-all dispatch",
  (surface) => Effect.gen(function* () {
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
      "*": () => { notifications.push("all"); },
    });
    const result = yield* (surface === "effect"
      ? billing.effects.subscribe(request()).pipe(Effect.provide(Logger.layer([logger])))
      : Effect.promise(() => billing.promise.subscribe(request())));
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
it.live("caller cancellation during a configured callback keeps acceptance and does not replay delivery", () =>
  Effect.gen(function* () {
    const db = yield* seed();
    const entered = yield* Deferred.make<void>();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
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
  (surface) => Effect.gen(function* () {
    const db = yield* seed();
    const uncertain: JazzDb = {
      ...db,
      serializableTransaction: (body) => db.serializableTransaction(body).pipe(
        Effect.andThen(Effect.fail(new JazzError({
          operation: "serializableTransaction",
          cause: new Error("secret-lost-authority-verdict"),
        }))),
      ),
    };
    let notifications = 0;
    const on = {
      "customer.updated": () => { notifications++; },
    } satisfies SubscriptionCallbacks;
    const billing = yield* bind(uncertain, on);
    const input = request();
    const result = yield* Effect.result(surface === "direct"
      ? subscribe(options(uncertain, on), input)
      : surface === "effect"
        ? billing.effects.subscribe(input)
        : Effect.tryPromise({
          try: () => billing.promise.subscribe(input),
          catch: (error) => {
            if (error instanceof SynzaError) return error;
            throw error;
          },
        }));
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert(result.failure instanceof SynzaError);
      const error = result.failure;
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.strictEqual(error.message, "The billing store did not confirm the subscription change.");
    }
    assert.strictEqual(notifications, 0);
    const accepted = yield* billingState(db);
    assert.lengthOf(accepted.subscriptions, 1);
    assert.lengthOf(accepted.entitlements, 1);
    const confirmed = yield* bind(db, on);
    assert.deepStrictEqual(yield* (surface === "direct"
      ? subscribe(options(db, on), input)
      : surface === "effect"
        ? confirmed.effects.subscribe(input)
        : Effect.promise(() => confirmed.promise.subscribe(input))),
    { status: "accepted", paymentUrl: null, requiredAction: null });
    assert.deepStrictEqual(yield* billingState(db), accepted);
    assert.strictEqual(notifications, 0);
  }),
);
