import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { feature, plan } from "synza";
import { acceptReadyVersions, retainCatalogVersions } from "synza/effect";
import { createSynzaClient } from "synza/client";
import { vi } from "vitest";
import { bindSynzaOperations } from "../../../synza/src/setup/synza.binding.ts";
import { startSynzaRuntime } from "../../../synza/src/setup/synza.runtime.ts";
import type { Identify } from "../../../synza/src/http/billing.handler.ts";
import { SynzaError } from "../../../synza/src/error/synzaError.ts";
import { makePurchaseIntegration } from "../../src/subscription/purchase.binding.ts";
import { makeBillingReads } from "../../src/billing/billing.read.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.die("HTTP setup must not synchronize the provider."),
  cleanUp: () => Effect.die("Unexpected cleanup."),
  deleteOwnedRecords: () => Effect.die("Unexpected deletion."),
};
const command = (input: unknown, path = "/synza/api/subscribe") =>
  new Request(`https://api.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
const selection = {
  planId: "free",
  requestKey: "http-purchase",
  successUrl: "/success",
  cancelUrl: "/cancel",
};
const fixture = Effect.fnUntraced(function* (identify: Identify) {
  const db = yield* openWebhookStore();
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [plan({ id: "free", includes: [feature({ id: "access", kind: "boolean" })()] })],
  });
  yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
  const portalCustomers: string[] = [];
  const integration = {
    customerProvider: provider,
    purchaseIntegration: makePurchaseIntegration({ db, tables: app }),
    billingReads: makeBillingReads(app),
    createCustomerPortalSession: (customerRowId: string) =>
      Effect.sync(() => {
        portalCustomers.push(customerRowId);
        return { url: "https://billing.stripe.com/session" };
      }),
  };
  const options = {
    context: { db, tables: app },
    integration,
    runtime: {
      guard: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      guardHandler: <E, R>(handler: (request: Request) => Effect.Effect<Response, E, R>) => handler,
    },
    handler: () => Effect.die("Unexpected webhook."),
    identify,
    returnUrlBase: "https://app.example",
    approvedReturnOrigins: ["https://app.example"],
  };
  return { db, options, portalCustomers, runtime: bindSynzaOperations(options) };
});

describe("Configured billing HTTP operations", () => {
  // @lat: [[setupCustomer#Execution flow]]
  it.effect("sets up a Customer, accepts a Free selection, and replays one purchase", () =>
    Effect.gen(function* () {
      const { db, runtime } = yield* fixture(() => ({
        customerId: "customer",
        email: "first@example.com",
      }));
      const first = yield* runtime.effects.handler(command(selection));
      assert.strictEqual(first.status, 200);
      const result = yield* Effect.promise(() => first.json());
      assert.deepStrictEqual(result, {
        status: "accepted",
        paymentUrl: null,
        requiredAction: null,
      });
      const accepted = yield* billingState(db);
      assert.strictEqual(accepted.customers.length, 1);
      assert.strictEqual(accepted.customers[0]?.email, "first@example.com");
      assert.strictEqual(accepted.subscriptions.length, 1);
      assert.strictEqual(accepted.stripeSubscriptions.length, 1);
      const replay = yield* runtime.effects.handler(command(selection));
      assert.strictEqual(replay.status, 200);
      assert.deepStrictEqual(yield* Effect.promise(() => replay.json()), result);
      assert.deepStrictEqual(yield* billingState(db), accepted);
    }),
  );

  // @lat: [[setupCustomer#Failure boundaries]]
  it.effect("preserves accepted setup after portal failure without reallocating on reentry", () =>
    Effect.gen(function* () {
      const { db, options } = yield* fixture(() => ({ customerId: "customer" }));
      const versions = yield* retainCatalogVersions(db, app, {
        plans: [
          plan({
            id: "default",
            group: "defaults",
            isDefault: true,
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
      let unavailable = true;
      const runtime = bindSynzaOperations({
        ...options,
        integration: {
          ...options.integration,
          createCustomerPortalSession: () =>
            unavailable
              ? Effect.fail(
                  new SynzaError({ code: "SERVICE_UNAVAILABLE", message: "Portal unavailable." }),
                )
              : Effect.succeed({ url: "https://billing.stripe.com/session" }),
        },
      });
      const portalRequest = () => command({ returnUrl: "/billing" }, "/synza/api/customer-portal");
      const failed = yield* runtime.effects.handler(portalRequest());
      assert.strictEqual(failed.status, 503);
      assert.deepStrictEqual(yield* Effect.promise(() => failed.json()), {
        code: "SERVICE_UNAVAILABLE",
        message: "Portal unavailable.",
      });
      const accepted = yield* billingState(db);
      assert.strictEqual(accepted.customers.length, 1);
      assert.strictEqual(accepted.subscriptions.length, 1);
      assert.strictEqual(accepted.entitlements.length, 1);
      unavailable = false;
      const retried = yield* runtime.effects.handler(portalRequest());
      assert.strictEqual(retried.status, 200);
      assert.deepStrictEqual(yield* Effect.promise(() => retried.json()), {
        url: "https://billing.stripe.com/session",
      });
      assert.deepStrictEqual(yield* billingState(db), accepted);
    }),
  );

  // @lat: [[billingApi#Return destinations]]
  it.effect("rejects unapproved destinations without Customer or billing writes", () =>
    Effect.gen(function* () {
      const { db, runtime, portalCustomers } = yield* fixture(() => ({ customerId: "customer" }));
      const before = yield* billingState(db);
      for (const request of [
        command({ ...selection, successUrl: "https://evil.example" }),
        command({ returnUrl: "https://evil.example" }, "/synza/api/customer-portal"),
      ]) {
        const response = yield* runtime.effects.handler(request);
        assert.strictEqual(response.status, 403);
      }
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.isEmpty(portalCustomers);
    }),
  );

  // @lat: [[billingApi#Client commands]]
  it.effect("connects both browser commands to configured operations through one transport", () =>
    Effect.gen(function* () {
      const { db, runtime, portalCustomers } = yield* fixture(() => ({ customerId: "customer" }));
      const requests: Request[] = [];
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        return runtime.promise.handler(request);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const client = createSynzaClient({ baseURL: "https://api.example/synza" });
      assert.strictEqual(
        (yield* Effect.promise(() => client.subscribe(selection))).status,
        "accepted",
      );
      assert.deepStrictEqual(
        yield* Effect.promise(() => client.customerPortal({ returnUrl: "/billing" })),
        {
          url: "https://billing.stripe.com/session",
        },
      );
      assert.deepStrictEqual(
        requests.map((request) => [new URL(request.url).pathname, request.credentials]),
        [
          ["/synza/api/subscribe", "include"],
          ["/synza/api/customer-portal", "include"],
        ],
      );
      const customers = yield* db.all(app.synza_customers);
      assert.deepStrictEqual(portalCustomers, [customers[0]?.id]);
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("finishes admitted Customer setup and selection after admission closes", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let release: (value: { customerId: string }) => void = () => {
        throw new Error("Identification has not started.");
      };
      const identity = new Promise<{ customerId: string }>((resolve) => {
        release = resolve;
      });
      const { db, options } = yield* fixture(() => {
        Deferred.doneUnsafe(entered, Effect.void);
        return identity;
      });
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => release({ customerId: "customer" })));
      const stopped = yield* Deferred.make<void>();
      const admission = yield* startSynzaRuntime({
        run: Deferred.await(stopped),
        ready: Effect.void,
        stop: () => {
          Deferred.doneUnsafe(stopped, Effect.void);
        },
      }).pipe(Scope.provide(scope));
      const runtime = bindSynzaOperations({ ...options, runtime: admission });
      const pending = yield* runtime.effects.handler(command(selection)).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Deferred.await(stopped);
      assert.isUndefined(closing.pollUnsafe(), "Shutdown must wait for admitted identification.");
      release({ customerId: "customer" });
      const response = yield* Fiber.join(pending);
      yield* Fiber.join(closing);
      assert.strictEqual(response.status, 200);
      assert.strictEqual((yield* db.all(app.synza_subscriptions)).length, 1);
      const rejected = yield* runtime.effects.handler(command(selection));
      assert.strictEqual(rejected.status, 503);
      assert.strictEqual(
        (yield* Effect.promise(() => rejected.json())).code,
        "SERVICE_UNAVAILABLE",
      );
    }),
  );
});
