import { assert, describe, it } from "@effect/vitest";
import { rejects } from "node:assert/strict";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { SynzaError } from "synza/effect";
import { bindSynzaOperations } from "../../../synza/src/setup/createSynza.ts";
import { startSynzaRuntime } from "../../../synza/src/setup/synza.runtime.ts";
import { vi } from "vitest";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { openWebhookStore } from "../fixtures/billing.fixture.ts";

describe("Billing runtime admission", () => {
  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect.each(["effect", "promise", "http", "promiseHttp"] as const)(
    "preserves an admitted %s result without holding disposal or closing supplied Jazz",
    (surface) => Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) => Scope.close(owned, Exit.void));
      const entered = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const stopGate = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined).pipe(Effect.asVoid));
      const pending = db.all(app.synza_customers.orderBy("id")).pipe(
        Effect.mapError(() => new SynzaError({
          code: "INTERNAL_ERROR", message: "Test storage read failed.",
        })),
        Effect.andThen(Deferred.succeed(entered, undefined)),
        Effect.andThen(Deferred.await(finish)),
        Effect.as({ status: "accepted" as const, paymentUrl: null, requiredAction: null }),
        Effect.ensuring(Deferred.succeed(released, undefined)),
      );
      const admission = yield* startSynzaRuntime({
        run: Deferred.await(stopGate),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(stopGate, Effect.void); },
      }).pipe(Scope.provide(scope));
      const runtime = bindSynzaOperations({
        runtime: admission,
        context: { db, tables: app },
        integration: {
          customerProvider: {
            occupiedPlanVersions: () => Effect.succeed([]),
            synchronize: () => Effect.void,
            cleanUp: () => Effect.void,
            deleteOwnedRecords: () => Effect.void,
          },
          subscribe: () => pending,
        },
        handler: () => pending.pipe(Effect.as(new Response(null, { status: 200 }))),
      });
      const input = {
        customerId: "customer", planId: "plan", successUrl: "/success", cancelUrl: "/cancel",
      };
      const request = new Request("https://app.example/billing");
      const operation: Effect.Effect<number | undefined, SynzaError> =
        surface === "effect" ? runtime.effects.subscribe(input).pipe(Effect.as(undefined))
        : surface === "http" ? runtime.effects.handler(request).pipe(Effect.map((response) => response.status))
        : Effect.tryPromise({
          try: () => surface === "promise"
            ? runtime.promise.subscribe(input).then((): number | undefined => undefined)
            : runtime.promise.handler(request).then((response) => response.status),
          catch: (error) => error instanceof SynzaError ? error : new SynzaError({
            code: "INTERNAL_ERROR", message: "Unexpected test Promise failure.",
          }),
        });
      const host = yield* operation.pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      yield* Scope.close(scope, Exit.void);
      yield* Effect.yieldNow;
      assert.isFalse(Deferred.isDoneUnsafe(released), "Admitted work stays caller-owned.");
      assert.isUndefined(host.pollUnsafe(), "Disposal must not cancel admitted work.");
      assert.strictEqual(
        (yield* Effect.flip(runtime.effects.subscribe(input))).code,
        "SERVICE_UNAVAILABLE",
      );
      assert.strictEqual((yield* runtime.effects.handler(request)).status, 503);
      yield* Deferred.succeed(finish, undefined);
      const result = yield* Fiber.join(host);
      assert.isTrue(Exit.isSuccess(result));
      if (Exit.isSuccess(result)) {
        assert.strictEqual(result.value, surface === "http" || surface === "promiseHttp" ? 200 : undefined);
      }
      assert.isTrue(Deferred.isDoneUnsafe(released));
      assert.isEmpty(yield* db.all(app.synza_customers.orderBy("id")));
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("closes HTTP and trusted admission after processor failure and scope closure", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const failure = yield* Deferred.make<void, SynzaError>();
      let calls = 0;
      let providerCalls = 0;
      const scope = yield* Scope.make();
      const admission = yield* startSynzaRuntime({
        run: Deferred.await(failure),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(failure, Effect.void); },
      }).pipe(Scope.provide(scope));
      const runtime = bindSynzaOperations({
        runtime: admission,
        context: { db, tables: app },
        integration: {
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
          subscribe: () =>
            Effect.sync(() => {
              calls++;
              return { status: "accepted" as const, paymentUrl: null, requiredAction: null };
            }),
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
      yield* runtime.effects.subscribe(input);
      assert.strictEqual(calls, 1);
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
      assert.strictEqual(calls, 1);
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(
        (yield* Effect.flip(runtime.effects.subscribe(input))).code,
        "SERVICE_UNAVAILABLE",
      );
      yield* assertOtherCallsDenied();
      assert.isEmpty(yield* db.all(app.synza_customers.orderBy("id")));
    }),
  );

  it.effect("preserves an admitted call when processor failure closes new calls", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const failure = yield* Deferred.make<void, SynzaError>();
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let calls = 0;
      const admission = yield* startSynzaRuntime({
        run: Deferred.await(failure),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(failure, Effect.void); },
      });
      const runtime = bindSynzaOperations({
        runtime: admission,
        context: { db, tables: app },
        integration: {
          customerProvider: {
            occupiedPlanVersions: () => Effect.succeed([]),
            synchronize: () => Effect.void,
            cleanUp: () => Effect.void,
            deleteOwnedRecords: () => Effect.void,
          },
          subscribe: Effect.fnUntraced(function* () {
            calls++;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(finish);
            return { status: "accepted" as const, paymentUrl: null, requiredAction: null };
          }),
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
          stop: () => { Deferred.doneUnsafe(stopGate, Effect.void); },
        }).pipe(Scope.provide(scope));
        const runtime = bindSynzaOperations({
          runtime: admission,
          context: { db, tables: app },
          integration: {
            customerProvider: {
              occupiedPlanVersions: () => Effect.succeed([]),
              synchronize: () => Effect.void,
              cleanUp: () => Effect.void,
              deleteOwnedRecords: () => Effect.void,
            },
            subscribe: () =>
              Effect.succeed({
                status: "accepted" as const,
                paymentUrl: null,
                requiredAction: null,
              }),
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

  it.effect("releases processor startup resources when scoped setup fails", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      let released = false;
      const startupError = new SynzaError({
        code: "SERVICE_UNAVAILABLE",
        message: "Processor startup failed.",
      });
      const error = yield* Effect.flip(
        Effect.scoped(
          startSynzaRuntime({
            run: Effect.fail(startupError).pipe(
              Effect.onExit(() =>
                Effect.sync(() => {
                  released = true;
                }),
              ),
            ),
            ready: Effect.never,
            stop: () => {},
          }),
        ),
      );
      assert.strictEqual(error, startupError);
      assert.isTrue(released);
      assert.isEmpty(yield* db.all(app.synza_customers.orderBy("id")));
    }),
  );
});
