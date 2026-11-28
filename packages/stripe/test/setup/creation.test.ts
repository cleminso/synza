import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { testApp, type TestAppImplementations } from "jazz-tools/testing";
import Stripe from "stripe";
import { createSynza } from "synza/effect";
import { stripe } from "../../src/index.ts";
import { billingTables } from "synza/schema";
import type { BillingApp, SynzaPlugin } from "../../../synza/src/setup/synza.plugin.ts";
import appFile from "../fixtures/generatedHost/jazz.app.json" with { type: "json" };
import permissionFile from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const hostTables = { host_notes: { columns: { text: "string" } } };
const mixedTables = { ...appFile.tables, ...hostTables };

const openHost = Effect.fnUntraced(function* (
  tables: Readonly<Record<string, unknown>>,
  options?: {
    readonly transforms: Readonly<Record<string, unknown>>;
    readonly implementations: TestAppImplementations;
  },
) {
  const app = testApp({ tables, transforms: options?.transforms ?? {} }, options?.implementations);
  const permissions = {
    $schema: permissionFile.$schema,
    tables: Object.fromEntries(
      Object.keys(tables).map((name) => [
        name,
        { read: "false", insert: "false", update: "false", delete: "false" },
      ]),
    ),
  };
  const jazz = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (owned) => Effect.promise(() => owned.close()),
  );
  // Dynamic fixtures deliberately bypass the public type to test runtime incompatibility.
  return { jazz, app, billingApp: app as unknown as BillingApp };
});

function destinationTransport(fail = false) {
  const requests: string[] = [];
  const httpClient = Stripe.createFetchHttpClient(async (input) => {
    const address =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(address).pathname;
    requests.push(path);
    return new Response(
      JSON.stringify(
        fail
          ? { error: { message: "fixture destination failure" } }
          : path === "/v1/account"
            ? { id: "acct_creation" }
            : path === "/v1/balance"
              ? { livemode: false, available: [], pending: [] }
              : { error: { message: "unexpected request" } },
      ),
      { status: fail ? 503 : 200, headers: { "content-type": "application/json" } },
    );
  });
  return {
    requests,
    plugin: stripe({
      apiKey: "sk_test_creation",
      signingSecret: "whsec_creation",
      stripeConfig: { httpClient, maxNetworkRetries: 0 },
    }),
  };
}

// @lat: [[setup#Integration configuration and lifecycle#Plugin configuration]]
// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
describe("Supplied-Jazz creation", () => {
  it("declares a plain Stripe plugin without startup I/O", () => {
    const transport = destinationTransport();
    assert.strictEqual(transport.plugin.id, "stripe");
    assert.include(Object.keys(transport.plugin.tables), "synza_stripe_customer");
    assert.deepStrictEqual(transport.requests, []);
  });

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("starts guarded operations in the host scope and leaves mixed host Jazz usable", () =>
    Effect.gen(function* () {
      const { jazz, app, billingApp } = yield* openHost(
        {
          ...mixedTables,
          host_notes: { columns: { text: { type: "string", transform: "host_text" } } },
        },
        {
          transforms: { host_text: { stored: "string", view: "string" } },
          implementations: {
            transforms: {
              host_text: {
                from: (value) => String(value).toUpperCase(),
                to: (value) => String(value).toLowerCase(),
              },
            },
          },
        },
      );
      const transport = destinationTransport();
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      const billing = yield* createSynza({
        storage: jazz,
        app: billingApp,
        plans: [],
        plugins: [transport.plugin],
      }).pipe(Scope.provide(scope));
      assert.deepStrictEqual(yield* billing.upsertCustomer({ id: "scoped-customer" }), {
        id: "scoped-customer",
      });
      assert.deepStrictEqual([...transport.requests].sort(), ["/v1/account", "/v1/balance"]);
      yield* Scope.close(scope, Exit.void);
      const refused = yield* billing.upsertCustomer({ id: "after-close" }).pipe(Effect.flip);
      assert.strictEqual(refused.code, "SERVICE_UNAVAILABLE");
      assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
      const customers = yield* Effect.promise(() => jazz.db.all(app.synza_customers));
      assert.deepStrictEqual(
        customers.map((row) => row.customerId),
        ["scoped-customer"],
      );
    }),
  );

  it.effect("leaves supplied Jazz usable after provider startup failure", () =>
    Effect.gen(function* () {
      const { jazz, app, billingApp } = yield* openHost(mixedTables);
      const transport = destinationTransport(true);
      const error = yield* createSynza({
        storage: jazz,
        app: billingApp,
        plans: [],
        plugins: [transport.plugin],
      }).pipe(Effect.flip);
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
      assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.synza_customers)), []);
    }),
  );

  it.effect(
    "waits for Jazz readiness and does not prepare a provider after its host scope closes",
    () =>
      Effect.gen(function* () {
        const { jazz, app, billingApp } = yield* openHost(mixedTables);
        const transport = destinationTransport();
        const readyEntered = yield* Deferred.make<void>();
        const releaseReady = yield* Deferred.make<void>();
        const complete = Effect.runPromiseWith(yield* Effect.context<never>());
        const nativeReady = jazz.ready.bind(jazz);
        jazz.ready = async () => {
          await complete(Deferred.succeed(readyEntered, undefined));
          await complete(Deferred.await(releaseReady));
          return nativeReady();
        };
        const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
          Scope.close(owned, Exit.void),
        );
        const starting = yield* createSynza({
          storage: jazz,
          app: billingApp,
          plans: [],
          plugins: [transport.plugin],
        }).pipe(Scope.provide(scope), Effect.flip, Effect.forkChild);
        yield* Deferred.await(readyEntered);
        assert.deepStrictEqual(transport.requests, []);
        assert.isUndefined(starting.pollUnsafe());
        yield* Scope.close(scope, Exit.void);
        yield* Deferred.succeed(releaseReady, undefined);
        const error = yield* Fiber.join(starting);
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.deepStrictEqual(transport.requests, []);
        jazz.ready = nativeReady;
        assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
      }),
  );

  it.effect(
    "permits extra nullable and defaulted billing columns without breaking native inserts",
    () =>
      Effect.gen(function* () {
        const { jazz, app, billingApp } = yield* openHost({
          ...mixedTables,
          synza_customers: {
            ...appFile.tables.synza_customers,
            columns: {
              ...appFile.tables.synza_customers.columns,
              hostNote: "string?",
              hostCounter: { type: "bigint", default: "9" },
            },
          },
        });
        const transport = destinationTransport();
        const billing = yield* createSynza({
          storage: jazz,
          app: billingApp,
          plans: [],
          plugins: [transport.plugin],
        });
        yield* billing.upsertCustomer({ id: "extended-customer" });
        const customers = yield* Effect.promise(() => jazz.db.all(app.synza_customers));
        assert.lengthOf(customers, 1);
        assert.strictEqual(customers[0]!.hostNote, null);
        assert.strictEqual(customers[0]!.hostCounter, 9n);
      }),
  );

  it.effect("rejects a transformed billing identifier before provider work", () =>
    Effect.gen(function* () {
      const { jazz, app, billingApp } = yield* openHost(
        {
          ...mixedTables,
          synza_customers: {
            ...appFile.tables.synza_customers,
            columns: {
              ...appFile.tables.synza_customers.columns,
              customerId: { type: "string", transform: "casefold" },
            },
          },
        },
        {
          transforms: { casefold: { stored: "string", view: "string" } },
          implementations: {
            transforms: {
              casefold: {
                from: (value) => String(value).toLowerCase(),
                to: (value) => String(value).toLowerCase(),
              },
            },
          },
        },
      );
      const transport = destinationTransport();
      const error = yield* createSynza({
        storage: jazz,
        app: billingApp,
        plans: [],
        plugins: [transport.plugin],
      }).pipe(Effect.flip);
      assert.strictEqual(error.code, "INVALID_INPUT");
      assert.deepStrictEqual(transport.requests, []);
      yield* Effect.promise(() => jazz.ready());
      assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
    }),
  );

  const incompatibleTables = [
    [
      "missing table",
      Object.fromEntries(
        Object.entries(mixedTables).filter(([name]) => name !== "synza_report_receipts"),
      ),
    ],
    [
      "column type",
      {
        ...mixedTables,
        synza_customers: {
          ...appFile.tables.synza_customers,
          columns: { ...appFile.tables.synza_customers.columns, customerId: "bigint" },
        },
      },
    ],
    [
      "column nullability",
      {
        ...mixedTables,
        synza_customers: {
          ...appFile.tables.synza_customers,
          columns: { ...appFile.tables.synza_customers.columns, customerId: "string?" },
        },
      },
    ],
    [
      "insert default",
      {
        ...mixedTables,
        synza_customers: {
          ...appFile.tables.synza_customers,
          columns: {
            ...appFile.tables.synza_customers.columns,
            billingSequence: { type: "bigint", default: "1" },
          },
        },
      },
    ],
    [
      "JSON constraints",
      {
        ...mixedTables,
        synza_customers: {
          ...appFile.tables.synza_customers,
          columns: {
            ...appFile.tables.synza_customers.columns,
            metadata: {
              json: { type: "object", additionalProperties: { type: "number" } },
              optional: true,
            },
          },
        },
      },
    ],
    [
      "required extra column",
      {
        ...mixedTables,
        synza_customers: {
          ...appFile.tables.synza_customers,
          columns: { ...appFile.tables.synza_customers.columns, hostRequired: "string" },
        },
      },
    ],
    [
      "required relation",
      {
        ...mixedTables,
        synza_stripe_customer: {
          ...appFile.tables.synza_stripe_customer,
          relations: {},
        },
      },
    ],
    [
      "required index",
      {
        ...mixedTables,
        synza_customers: {
          ...appFile.tables.synza_customers,
          indexes: ["customerId"],
        },
      },
    ],
  ] as const;

  // @lat: [[setup#Integration configuration and lifecycle#Storage and platform configuration]]
  it.effect.each(incompatibleTables)(
    "rejects incompatible %s before provider work",
    ([_name, tables]) =>
      Effect.gen(function* () {
        const { jazz, app, billingApp } = yield* openHost(tables);
        const transport = destinationTransport();
        const error = yield* createSynza({
          storage: jazz,
          app: billingApp,
          plans: [],
          plugins: [transport.plugin],
        }).pipe(Effect.flip);
        assert.strictEqual(error.code, "INVALID_INPUT");
        assert.deepStrictEqual(transport.requests, []);
        // The host's schema can still initialize and serve its unrelated tables.
        yield* Effect.promise(() => jazz.ready());
        assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
      }),
  );

  it.effect.each(["duplicate identifier", "second payment provider", "table collision"] as const)(
    "rejects a %s before opening Jazz or contacting Stripe",
    (kind) =>
      Effect.gen(function* () {
        const { jazz, billingApp } = yield* openHost(mixedTables);
        const transport = destinationTransport();
        // Declaration doubles isolate each plugin rule; provider execution remains real assembly.
        const extra: SynzaPlugin =
          kind === "duplicate identifier"
            ? { id: "stripe", tables: {} }
            : kind === "second payment provider"
              ? {
                  id: "another-provider",
                  tables: {},
                  payment: transport.plugin.payment,
                }
              : {
                  id: "extension",
                  tables: { synza_customers: billingTables.synza_customers },
                };
        const error = yield* createSynza({
          storage: jazz,
          app: billingApp,
          plans: [],
          plugins: [transport.plugin, extra],
        }).pipe(Effect.flip);
        assert.strictEqual(error.code, "INVALID_INPUT");
        assert.throws(() => jazz.appId);
        assert.deepStrictEqual(transport.requests, []);
      }),
  );
});
