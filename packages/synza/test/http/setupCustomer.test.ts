import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, type JazzDb } from "jazz-tools/effect";

import { feature, plan } from "#catalog/catalog.model.ts";
import { acceptReadyVersions, retainCatalogVersions } from "#catalog/catalog.service.ts";
import { mapStorageError } from "#customer/customer.ts";
import { upsertCustomer } from "#customer/upsertCustomer.command.ts";
import { SynzaError } from "#error/synzaError.ts";
import { setupHttpCustomer } from "#http/setupCustomer.service.ts";
import type {
  PurchaseOperationFacts,
  PurchaseStore,
} from "#subscription/purchaseIntegration.model.ts";
import { selectSubscription } from "#subscription/subscribe.service.ts";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

// Native local acceptance; payment facts and provider execution are test doubles.
const provider = {
  occupiedPlanVersions: () => Effect.succeed<readonly string[]>([]),
  synchronize: () => Effect.die("HTTP setup must not synchronize the provider."),
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};
const subscribe = {
  action: "subscribe" as const,
  input: { planId: "paid", requestKey: "key", successUrl: "/success", cancelUrl: "/cancel" },
};
const openStore = Effect.fnUntraced(function* () {
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  const db = Jazz.fromDb(backend.db);
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [
      plan({
        id: "free",
        group: "main",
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
  yield* acceptReadyVersions(db, app, versions, () => Effect.die("Free Plan."));
  let retained: PurchaseOperationFacts | undefined;
  const integration: PurchaseStore<SynzaError> = {
    find: () => Effect.succeed(retained ? [retained] : []),
    list: () => Effect.succeed([]),
    readSource: () => Effect.succeed({ hasBinding: false, futureIntent: "none" }),
  };
  const options = {
    db,
    tables: app,
    customerProvider: provider,
    purchaseIntegration: integration,
    reads: { subscriptions: () => Effect.succeed(new Map()) },
    returnUrlBase: "https://old.example",
    approvedReturnOrigins: ["https://old.example", "https://new.example"],
  };
  const retain = (customerId: string, outcome: PurchaseOperationFacts["outcome"]) => {
    retained = {
      id: "operation",
      customerId,
      planVersionId: "version",
      requestKey: "key",
      requestedTransition: "selectPlan",
      outcome,
      requestedPlanId: "paid",
      sourceAssignmentId: null,
      resultAssignmentId: "assignment",
      recordedAt: new Date(),
      hasBoundSource: false,
      localOnly: false,
    };
    return retained;
  };
  return { db, options, retain };
});

describe("automatic HTTP Customer setup", () => {
  it.live.each(["accepted", "scheduled", "confirmedFailure", "closedWithoutActivation"] as const)(
    "replays core $outcome without navigation or provider execution",
    (outcome) =>
      Effect.gen(function* () {
        const { db, options, retain } = yield* openStore();
        yield* upsertCustomer(db, app, { id: "customer" }, provider);
        retain((yield* db.all(app.synza_customers))[0]!.id, outcome);
        const before = yield* db.all(app.synza_subscriptions);
        const unexpected = () => Effect.die("Terminal replay must not execute a purchase.");
        const result = yield* selectSubscription(
          {
            ...options,
            returnUrlBase: "invalid base",
            approvedReturnOrigins: [],
            integration: {
              ...options.purchaseIntegration,
              insert: unexpected,
              recordOutcome: unexpected,
              assertExecutable: unexpected,
              continuePurchase: unexpected,
            },
          },
          {
            customerId: "customer",
            ...subscribe.input,
            successUrl: "changed invalid URL",
            cancelUrl: "//changed.example",
          },
        ).pipe(Effect.result);
        if (outcome === "accepted" || outcome === "scheduled") {
          assert.strictEqual(result._tag, "Success");
          if (result._tag === "Success") {
            assert.isFalse(result.success.changed);
            assert.deepStrictEqual(result.success.result, {
              status: outcome,
              paymentUrl: null,
              requiredAction: null,
            });
          }
        } else {
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            if (result.failure instanceof SynzaError) {
              assert.strictEqual(result.failure.code, "CONFLICT");
            } else {
              assert.fail("Expected a terminal purchase conflict.");
            }
          }
        }
        assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), before);
      }),
  );
  // @lat: [[billingApi#Return destinations]]
  it.live.each(["subscribe", "customerPortal"] as const)(
    "rejects unauthorized %s destinations before Customer or default writes",
    (action) =>
      Effect.gen(function* () {
        const { db, options } = yield* openStore();
        const result = yield* Effect.result(
          setupHttpCustomer(
            options,
            { customerId: "customer" },
            action === "subscribe"
              ? { ...subscribe, input: { ...subscribe.input, successUrl: "https://evil.example" } }
              : { action, input: { returnUrl: "https://evil.example" } },
          ),
        );
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.code, "FORBIDDEN");
        assert.lengthOf(yield* db.all(app.synza_customers), 0);
        assert.lengthOf(yield* db.all(app.synza_subscriptions), 0);
        assert.lengthOf(yield* db.all(app.synza_entitlements), 0);
      }),
  );

  it.live("returns one generated key and original relative destinations after accepted setup", () =>
    Effect.gen(function* () {
      const { db, options } = yield* openStore();
      const notifications: unknown[] = [];
      const result = yield* setupHttpCustomer(
        {
          ...options,
          on: {
            "customer.updated": ({ payload }) => {
              notifications.push(payload);
            },
          },
        },
        { customerId: "customer", email: "email@example.com" },
        {
          action: "subscribe",
          input: { planId: "paid", successUrl: "/success", cancelUrl: "/cancel" },
        },
      );
      assert.strictEqual(result.action, "subscribe");
      if (result.action !== "subscribe") return;
      assert.isString(result.input.requestKey);
      assert.isNotEmpty(result.input.requestKey);
      assert.strictEqual(result.input.successUrl, "/success");
      assert.strictEqual(result.input.cancelUrl, "/cancel");
      assert.strictEqual(result.input.customerId, "customer");
      assert.strictEqual((yield* db.all(app.synza_customers))[0]!.email, "email@example.com");
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 1);
      assert.deepStrictEqual(notifications, [
        {
          customerId: "customer",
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
        },
      ]);
    }),
  );

  it.live("sets up portal Customer defaults and returns the approved absolute destination", () =>
    Effect.gen(function* () {
      const { db, options } = yield* openStore();
      const result = yield* setupHttpCustomer(
        options,
        { customerId: "customer", metadata: { host: "yes" } },
        { action: "customerPortal", input: { returnUrl: "/billing" } },
      );
      assert.deepStrictEqual(result, {
        action: "customerPortal",
        input: { customerId: "customer", returnUrl: "https://old.example/billing" },
      });
      assert.lengthOf(yield* db.all(app.synza_customers), 1);
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 1);
      assert.lengthOf(yield* db.all(app.synza_entitlements), 1);
    }),
  );

  // @lat: [[purchases#Reentry and replay]]
  it.live.each(
    (["accepted", "scheduled", "confirmedFailure", "closedWithoutActivation"] as const).flatMap(
      (outcome) => [false, true].map((removing) => ({ outcome, removing })),
    ),
  )("replays $outcome intent without setup when removing=$removing", ({ outcome, removing }) =>
    Effect.gen(function* () {
      const { db, options, retain } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer", name: "Original" }, provider);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          if (removing)
            yield* tx.update(app.synza_customers, customer.id, {
              removalId: crypto.randomUUID(),
            });
          const assignments = yield* tx.all(app.synza_subscriptions);
          for (const assignment of assignments)
            yield* tx.delete(app.synza_subscriptions, assignment.id);
        }),
      );
      retain(customer.id, outcome);
      const before = yield* db.all(app.synza_customers);
      const assignments = yield* db.all(app.synza_subscriptions);
      const entitlements = yield* db.all(app.synza_entitlements);
      const notifications: string[] = [];
      const result = yield* setupHttpCustomer(
        {
          ...options,
          returnUrlBase: "https://new.example",
          on: {
            "customer.updated": ({ payload }) => {
              notifications.push(payload.customerId);
            },
          },
        },
        { customerId: "customer", name: "Must not patch" },
        subscribe,
      );
      assert.deepStrictEqual(result, {
        action: "subscribe",
        input: { customerId: "customer", ...subscribe.input },
      });
      assert.deepStrictEqual(yield* db.all(app.synza_customers), before);
      assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), assignments);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), entitlements);
      assert.deepStrictEqual(notifications, []);
    }),
  );

  it.live("rejects changed retained intent before profile patches or missing defaults", () =>
    Effect.gen(function* () {
      const { db, options, retain } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer", name: "Original" }, provider);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      const assignment = (yield* db.all(app.synza_subscriptions))[0]!;
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_subscriptions, assignment.id));
      retain(customer.id, "unresolved");
      const before = yield* db.all(app.synza_customers);
      const result = yield* Effect.result(
        setupHttpCustomer(
          options,
          { customerId: "customer", name: "Must not patch" },
          { ...subscribe, input: { ...subscribe.input, planId: "different" } },
        ),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "CONFLICT");
      assert.deepStrictEqual(yield* db.all(app.synza_customers), before);
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 0);
    }),
  );

  it.live("does not bypass removal for unresolved continuation", () =>
    Effect.gen(function* () {
      const { db, options, retain } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      retain(customer.id, "unresolved");
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, customer.id, { removalId: crypto.randomUUID() }),
      );
      const result = yield* Effect.result(
        setupHttpCustomer(options, { customerId: "customer" }, subscribe),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "CONFLICT");
    }),
  );

  it.live(
    "replays terminal identity without inspecting changed destinations or configuration",
    () =>
      Effect.gen(function* () {
        const { db, options, retain } = yield* openStore();
        yield* upsertCustomer(db, app, { id: "customer", name: "Original" }, provider);
        retain((yield* db.all(app.synza_customers))[0]!.id, "accepted");
        const before = yield* db.all(app.synza_customers);
        const result = yield* Effect.result(
          setupHttpCustomer(
            {
              ...options,
              returnUrlBase: "not a URL",
              approvedReturnOrigins: [],
            },
            { customerId: "customer", name: "Must not patch" },
            {
              ...subscribe,
              input: {
                ...subscribe.input,
                successUrl: "not a URL",
                cancelUrl: "//changed.example",
              },
            },
          ),
        );
        assert.strictEqual(result._tag, "Success");
        assert.deepStrictEqual(yield* db.all(app.synza_customers), before);
      }),
  );

  // @lat: [[storage#Customer setup acceptance]]
  // A retained key captured after identify must invalidate setup's earlier decision.
  it.live("rechecks a concurrent retained key before accepting profile or default changes", () =>
    Effect.gen(function* () {
      const { db, options, retain } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer", name: "Original" }, provider);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      const assignment = (yield* db.all(app.synza_subscriptions))[0]!;
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_subscriptions, assignment.id));
      const operation = retain(customer.id, "unresolved");
      const decided = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
      let held = false;
      const competing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body(tx).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (held) return;
                  held = true;
                  yield* Deferred.succeed(decided, undefined);
                  yield* Deferred.await(release);
                }),
              ),
            ),
          ),
      };
      const keys: string[] = [];
      const notifications: string[] = [];
      const setup = yield* setupHttpCustomer(
        {
          ...options,
          db: competing,
          on: {
            "customer.updated": ({ payload }) => {
              notifications.push(payload.customerId);
            },
          },
          purchaseIntegration: {
            ...options.purchaseIntegration,
            find: (tx, customerId, requestKey) =>
              Effect.gen(function* () {
                keys.push(requestKey);
                const row = (yield* tx.all(app.synza_customers.where({ id: customerId })))[0]!;
                return row.metadata === null
                  ? []
                  : [
                      {
                        ...operation,
                        requestKey,
                        requestedPlanId: "different",
                      },
                    ];
              }).pipe(Effect.mapError((error) => new SynzaError(mapStorageError(error)))),
          },
        },
        { customerId: "customer", name: "Must not patch" },
        {
          action: "subscribe",
          input: { planId: "paid", successUrl: "/success", cancelUrl: "/cancel" },
        },
      ).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(decided);
      assert.deepStrictEqual(notifications, []);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, customer.id, { metadata: { retained: "yes" } }),
      );
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(setup);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "CONFLICT");
      assert.strictEqual(new Set(keys).size, 1);
      assert.deepStrictEqual(notifications, []);
      const retainedCustomer = (yield* db.all(app.synza_customers))[0]!;
      assert.strictEqual(retainedCustomer.name, "Original");
      assert.deepStrictEqual(retainedCustomer.metadata, { retained: "yes" });
      assert.strictEqual(retainedCustomer.billingSequence, customer.billingSequence);
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 0);
    }),
  );
});
