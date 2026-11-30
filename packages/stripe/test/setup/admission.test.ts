import { assert, describe, it } from "@effect/vitest";
import { rejects } from "node:assert/strict";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { feature, plan } from "synza";
import {
  acceptReadyVersions,
  retainCatalogVersions,
  SynzaError,
  upsertCustomer,
} from "synza/effect";
import { bindSynzaOperations } from "../../../synza/src/setup/synza.binding.ts";
import { startSynzaRuntime } from "../../../synza/src/setup/synza.runtime.ts";
import { vi } from "vitest";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { makePurchaseIntegration } from "../../src/subscription/purchase.binding.ts";
import { makeBillingReads } from "../../src/billing/billing.read.ts";

const customerProvider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.die("Unexpected provider synchronization."),
  cleanUp: () => Effect.die("Unexpected provider cleanup."),
  deleteOwnedRecords: () => Effect.die("Unexpected provider deletion."),
};

const seedSelection = Effect.fnUntraced(function* () {
  const db = yield* openWebhookStore();
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [plan({ id: "plan", includes: [feature({ id: "access", kind: "boolean" })()] })],
  });
  yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
  yield* upsertCustomer(db, app, { id: "customer" }, customerProvider);
  return {
    db,
    purchaseIntegration: makePurchaseIntegration({ db, tables: app }),
  };
});

describe("Billing runtime admission", () => {
  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect.each(["http", "promiseHttp"] as const)(
    "drains admitted %s handlers without taking execution ownership",
    (surface) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
          Scope.close(owned, Exit.void),
        );
        const entered = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const stopGate = yield* Deferred.make<void>();
        let executions = 0;
        let responseConstructed = false;
        yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined).pipe(Effect.asVoid));
        const pending = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(
            Effect.sync(() => {
              responseConstructed = true;
              return new Response(null, { status: 200 });
            }),
          ),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        );
        const admission = yield* startSynzaRuntime({
          run: Deferred.await(stopGate),
          ready: Effect.void,
          stop: () => {
            Deferred.doneUnsafe(stopGate, Effect.void);
          },
        }).pipe(Scope.provide(scope));
        const runtime = bindSynzaOperations({
          approvedReturnOrigins: ["https://app.example"],
          runtime: admission,
          context: { db, tables: app },
          integration: {
            billingReads: makeBillingReads(app),
            createCustomerPortalSession: () => Effect.die("Unexpected portal session."),
            customerProvider,
            purchaseIntegration: makePurchaseIntegration({ db, tables: app }),
          },
          handler: () => {
            executions++;
            return pending;
          },
        });
        const request = new Request("https://app.example/synza/webhook");
        const handle = () =>
          surface === "http"
            ? runtime.effects.handler(request)
            : Effect.promise(() => runtime.promise.handler(request));
        const host = yield* handle().pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(stopGate);
        assert.isUndefined(closing.pollUnsafe(), "Disposal must wait for admitted handlers.");
        assert.isFalse(Deferred.isDoneUnsafe(released), "Admitted work stays caller-owned.");
        assert.isUndefined(host.pollUnsafe(), "Disposal must not cancel admitted work.");
        assert.isFalse(responseConstructed);
        assert.strictEqual((yield* handle()).status, 503);
        assert.strictEqual(executions, 1, "Closed admission must not invoke the handler.");
        yield* Deferred.succeed(finish, undefined);
        const result = yield* Fiber.join(host);
        yield* Fiber.join(closing);
        assert.strictEqual(result.status, 200);
        assert.isTrue(responseConstructed);
        assert.isTrue(Deferred.isDoneUnsafe(released));
        assert.isEmpty(yield* db.all(app.synza_customers.orderBy("id")));
      }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("closes HTTP and trusted admission after processor failure and scope closure", () =>
    Effect.gen(function* () {
      const { db, purchaseIntegration } = yield* seedSelection();
      const failure = yield* Deferred.make<void, SynzaError>();
      let providerCalls = 0;
      const scope = yield* Scope.make();
      const admission = yield* startSynzaRuntime({
        run: Deferred.await(failure),
        ready: Effect.void,
        stop: () => {
          Deferred.doneUnsafe(failure, Effect.void);
        },
      }).pipe(Scope.provide(scope));
      const runtime = bindSynzaOperations({
        approvedReturnOrigins: ["https://app.example"],
        returnUrlBase: "https://app.example",
        runtime: admission,
        context: { db, tables: app },
        integration: {
          billingReads: makeBillingReads(app),
          createCustomerPortalSession: () => Effect.die("Unexpected portal session."),
          customerProvider: {
            occupiedPlanVersions: () =>
              Effect.sync(() => {
                providerCalls++;
                return [];
              }),
            synchronize: () =>
              Effect.sync(() => {
                providerCalls++;
              }),
            cleanUp: () =>
              Effect.sync(() => {
                providerCalls++;
              }),
            deleteOwnedRecords: () =>
              Effect.sync(() => {
                providerCalls++;
              }),
          },
          purchaseIntegration,
        },
        handler: () => Effect.succeed(new Response(null, { status: 200 })),
      });
      const input = {
        customerId: "customer",
        planId: "plan",
        successUrl: "/success",
        cancelUrl: "/cancel",
      };
      const delayed = runtime.effects.subscribe(input);
      assert.deepStrictEqual(yield* runtime.effects.subscribe(input), {
        status: "accepted",
        paymentUrl: null,
        requiredAction: null,
      });
      const accepted = yield* billingState(db);
      const transaction = vi.spyOn(db, "serializableTransaction");
      yield* Effect.addFinalizer(() => Effect.sync(() => transaction.mockRestore()));
      const assertOtherCallsDenied = Effect.fnUntraced(function* () {
        const allowanceInput = { customerId: "customer", featureId: "feature" };
        const reportInput = { ...allowanceInput, attemptId: "attempt" };
        const customerInput = { id: "customer" };
        const operations = [
          [
            runtime.effects.check(allowanceInput).pipe(Effect.asVoid),
            () => runtime.promise.check(allowanceInput),
          ],
          [
            runtime.effects.report(reportInput).pipe(Effect.asVoid),
            () => runtime.promise.report(reportInput),
          ],
          [
            runtime.effects.upsertCustomer(customerInput).pipe(Effect.asVoid),
            () => runtime.promise.upsertCustomer(customerInput),
          ],
          [
            runtime.effects.deleteCustomer(customerInput).pipe(Effect.asVoid),
            () => runtime.promise.deleteCustomer(customerInput),
          ],
        ] as const;
        for (const [effect, promise] of operations) {
          const error = yield* Effect.flip(effect);
          assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
          yield* Effect.promise(() =>
            rejects(
              promise(),
              (error: unknown) =>
                error instanceof SynzaError && error.code === "SERVICE_UNAVAILABLE",
            ),
          );
        }
        assert.strictEqual(transaction.mock.calls.length, 0);
        assert.strictEqual(providerCalls, 0);
      });
      yield* Deferred.fail(
        failure,
        new SynzaError({
          code: "SERVICE_UNAVAILABLE",
          message: "Processor unavailable.",
        }),
      );
      yield* Effect.yieldNow;
      assert.strictEqual(
        (yield* Effect.flip(runtime.effects.subscribe(input))).code,
        "SERVICE_UNAVAILABLE",
      );
      assert.strictEqual((yield* Effect.flip(delayed)).code, "SERVICE_UNAVAILABLE");
      yield* Effect.promise(() =>
        rejects(
          runtime.promise.subscribe(input),
          (error: unknown) => error instanceof SynzaError && error.code === "SERVICE_UNAVAILABLE",
        ),
      );
      assert.strictEqual(
        (yield* runtime.effects.handler(new Request("https://app.example/webhook"))).status,
        503,
      );
      yield* assertOtherCallsDenied();
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(
        (yield* Effect.flip(runtime.effects.subscribe(input))).code,
        "SERVICE_UNAVAILABLE",
      );
      yield* assertOtherCallsDenied();
      assert.deepStrictEqual(yield* billingState(db), accepted);
    }),
  );

  it.effect("preserves an admitted call when processor failure closes new calls", () =>
    Effect.gen(function* () {
      const { db, purchaseIntegration } = yield* seedSelection();
      const failure = yield* Deferred.make<void, SynzaError>();
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let calls = 0;
      const admission = yield* startSynzaRuntime({
        run: Deferred.await(failure),
        ready: Effect.void,
        stop: () => {
          Deferred.doneUnsafe(failure, Effect.void);
        },
      });
      const runtime = bindSynzaOperations({
        approvedReturnOrigins: ["https://app.example"],
        returnUrlBase: "https://app.example",
        runtime: admission,
        context: { db, tables: app },
        integration: {
          billingReads: makeBillingReads(app),
          createCustomerPortalSession: () => Effect.die("Unexpected portal session."),
          customerProvider: {
            occupiedPlanVersions: () => Effect.succeed([]),
            synchronize: () => Effect.void,
            cleanUp: () => Effect.void,
            deleteOwnedRecords: () => Effect.void,
          },
          purchaseIntegration: {
            ...purchaseIntegration,
            find: Effect.fnUntraced(function* (tx, customerId, requestKey) {
              calls++;
              const found = yield* purchaseIntegration.find(tx, customerId, requestKey);
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(finish);
              return found;
            }),
          },
        },
        handler: () => Effect.succeed(new Response(null, { status: 200 })),
      });
      const input = {
        customerId: "customer",
        planId: "plan",
        successUrl: "/success",
        cancelUrl: "/cancel",
      };
      const admitted = yield* runtime.effects.subscribe(input).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Deferred.fail(
        failure,
        new SynzaError({
          code: "SERVICE_UNAVAILABLE",
          message: "Processor unavailable.",
        }),
      );
      yield* Effect.yieldNow;
      assert.strictEqual(
        (yield* Effect.flip(runtime.effects.subscribe(input))).code,
        "SERVICE_UNAVAILABLE",
      );
      yield* Deferred.succeed(finish, undefined);
      assert.strictEqual((yield* Fiber.join(admitted)).status, "accepted");
      assert.strictEqual(calls, 1);
    }),
  );

  it.effect(
    "closes healthy admission before processor cleanup without closing supplied storage",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const scope = yield* Scope.make();
        let inspected = false;
        let inspectCleanup = () => Effect.void;
        const stopGate = yield* Deferred.make<void>();
        const admission = yield* startSynzaRuntime({
          run: Deferred.await(stopGate).pipe(Effect.onExit(() => inspectCleanup())),
          ready: Effect.void,
          stop: () => {
            Deferred.doneUnsafe(stopGate, Effect.void);
          },
        }).pipe(Scope.provide(scope));
        const runtime = bindSynzaOperations({
          approvedReturnOrigins: ["https://app.example"],
          runtime: admission,
          context: { db, tables: app },
          integration: {
            billingReads: makeBillingReads(app),
            createCustomerPortalSession: () => Effect.die("Unexpected portal session."),
            customerProvider: {
              occupiedPlanVersions: () => Effect.succeed([]),
              synchronize: () => Effect.void,
              cleanUp: () => Effect.void,
              deleteOwnedRecords: () => Effect.void,
            },
            purchaseIntegration: makePurchaseIntegration({ db, tables: app }),
          },
          handler: () => Effect.succeed(new Response(null, { status: 200 })),
        });
        inspectCleanup = Effect.fnUntraced(function* () {
          assert.strictEqual(
            (yield* runtime.effects.handler(new Request("https://app.example/webhook"))).status,
            503,
          );
          const error = yield* Effect.flip(
            runtime.effects.subscribe({
              customerId: "customer",
              planId: "plan",
              successUrl: "/success",
              cancelUrl: "/cancel",
            }),
          );
          assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
          inspected = true;
        }, Effect.orDie);
        yield* Scope.close(scope, Exit.void);
        assert.isTrue(inspected);
        assert.isEmpty(yield* db.all(app.synza_customers.orderBy("id")));
      }),
  );
});
