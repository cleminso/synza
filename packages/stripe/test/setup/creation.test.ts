import { rejects } from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Logger, Scope } from "effect";
import { createJazz, memory, sqlite } from "jazz-tools/backend";
import { testApp, type TestAppImplementations } from "jazz-tools/testing";
import Stripe from "stripe";
import { vi } from "vitest";

import { createSynza as createPromiseSynza } from "synza";
import { createSynza, SynzaError } from "synza/effect";
import type { BillingApp, SynzaPlugin } from "synza/plugin";
import { billingTables } from "synza/schema";

import { stripe } from "#index.ts";
import { app as managedApp } from "#jazz/managed-app/jazz.generated.ts";
import managedPermissions from "#jazz/managed-app/jazz.permissions.json" with { type: "json" };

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

// @lat: [[setup#Integration configuration and lifecycle#Storage and platform configuration]]
// @lat: [[storage#Storage modes]]
describe("Synza-managed creation", () => {
  // @lat: [[authorization#Native data access]]
  it("ships deny permissions for every table in the complete billing app", () => {
    const tableNames = Object.keys(managedApp.wasmSchema).sort();
    assert.deepStrictEqual(Object.keys(managedPermissions.tables).sort(), tableNames);
    for (const table of Object.values(managedPermissions.tables)) {
      assert.deepStrictEqual(table, {
        read: "false",
        insert: "false",
        update: "false",
        delete: "false",
      });
    }
  });

  it("rejects invalid native permissions during storage initialization", async () => {
    const directory = await mkdtemp(join(tmpdir(), "synza-permissions-"));
    const storage = createJazz({
      app: managedApp,
      permissions: {
        ...managedPermissions,
        tables: {
          ...managedPermissions.tables,
          synza_customers: {
            ...managedPermissions.tables.synza_customers,
            read: "unknown_permission_function()",
          },
        },
      },
      store: sqlite({ path: join(directory, "unopened"), blobs: "sqlite" }),
    });
    try {
      await rejects(() => storage.ready(), /unknown function.*unknown_permission_function/);
    } finally {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.effect("uses the packaged app without requiring host artifacts", () =>
    Effect.gen(function* () {
      const transport = destinationTransport();
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      const billing = yield* createSynza({
        storage: { type: "memory" },
        plans: [],
        plugins: [transport.plugin],
      }).pipe(Scope.provide(scope));
      assert.deepStrictEqual(yield* billing.upsertCustomer({ id: "managed-customer" }), {
        id: "managed-customer",
      });
      assert.strictEqual(
        (yield* billing.getCustomer({ id: "managed-customer" }))?.id,
        "managed-customer",
      );
      yield* Scope.close(scope, Exit.void);
      const refused = yield* billing.upsertCustomer({ id: "after-close" }).pipe(Effect.flip);
      assert.strictEqual(refused.code, "SERVICE_UNAVAILABLE");
    }),
  );

  it.effect("rejects duplicate SQLite acquisition without changing the first instance", () =>
    Effect.gen(function* () {
      const path = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-managed-"))),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      );
      const first = destinationTransport();
      const second = destinationTransport();
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      const billing = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [first.plugin],
      }).pipe(Scope.provide(scope));
      yield* billing.upsertCustomer({ id: "retained-customer" });
      const duplicate = yield* createSynza({
        storage: { type: "sqlite", path: join(path, "."), blobs: "sqlite" },
        plans: [],
        plugins: [second.plugin],
      }).pipe(Effect.flip);
      assert.strictEqual(duplicate.code, "CONFLICT");
      assert.deepStrictEqual(second.requests, []);
      assert.strictEqual(
        (yield* billing.getCustomer({ id: "retained-customer" }))?.id,
        "retained-customer",
      );
      yield* Scope.close(scope, Exit.void);
      const reopened = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [second.plugin],
      });
      assert.strictEqual(
        (yield* reopened.getCustomer({ id: "retained-customer" }))?.id,
        "retained-customer",
      );
    }),
  );

  it.effect("releases a managed target after provider startup fails", () =>
    Effect.gen(function* () {
      const path = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-managed-failure-"))),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      );
      const failing = destinationTransport(true);
      const error = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [failing.plugin],
      }).pipe(Effect.flip);
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      const transport = destinationTransport();
      const billing = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [transport.plugin],
      });
      assert.deepStrictEqual(yield* billing.upsertCustomer({ id: "after-failure" }), {
        id: "after-failure",
      });
    }),
  );

  it.effect("cleans up failed native initialization before allowing the same target again", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-managed-native-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const path = join(directory, "store");
      yield* Effect.promise(() => writeFile(path, "not a directory"));
      const transport = destinationTransport();
      const error = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [transport.plugin],
      }).pipe(Effect.flip);
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.deepStrictEqual(transport.requests, []);
      yield* Effect.promise(() => rm(path));
      const billing = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [transport.plugin],
      });
      assert.deepStrictEqual(yield* billing.upsertCustomer({ id: "native-retry" }), {
        id: "native-retry",
      });
    }),
  );

  it.effect("releases interrupted startup without closing the caller scope", () =>
    Effect.gen(function* () {
      const path = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-managed-interruption-"))),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      );
      const entered = yield* Deferred.make<void>();
      const blocked = yield* Deferred.make<never>();
      const transport = destinationTransport();
      const starting = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [
          {
            ...transport.plugin,
            payment: {
              ...transport.plugin.payment!,
              prepare: () =>
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(blocked))),
            },
          },
        ],
      }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(starting);
      assert.deepStrictEqual(transport.requests, []);
      const billing = yield* createSynza({
        storage: { type: "sqlite", path, blobs: "sqlite" },
        plans: [],
        plugins: [transport.plugin],
      });
      assert.deepStrictEqual(yield* billing.upsertCustomer({ id: "after-interruption" }), {
        id: "after-interruption",
      });
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("keeps managed Jazz open until an admitted Customer call finishes", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const observed = yield* Deferred.make<readonly string[]>();
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const transport = destinationTransport();
      const payment = transport.plugin.payment!;
      const billing = yield* createSynza({
        storage: { type: "memory" },
        plans: [],
        plugins: [
          {
            ...transport.plugin,
            payment: {
              ...payment,
              prepare: (context) =>
                payment.prepare(context).pipe(
                  Effect.map((prepared) => ({
                    ...prepared,
                    integration: {
                      ...prepared.integration,
                      customerProvider: {
                        ...prepared.integration.customerProvider,
                        synchronize: Effect.fnUntraced(function* () {
                          yield* Deferred.succeed(entered, undefined);
                          yield* Deferred.await(release);
                          const rows = yield* context.db
                            .all(context.app.synza_customers)
                            .pipe(Effect.orDie);
                          yield* Deferred.succeed(
                            observed,
                            rows.map((row) => row.customerId),
                          );
                        }),
                      },
                    },
                    processor: {
                      ...prepared.processor,
                      stop: () => {
                        Deferred.doneUnsafe(stopped, Effect.void);
                        prepared.processor.stop();
                      },
                    },
                  })),
                ),
            },
          },
        ],
      }).pipe(Scope.provide(scope));
      const pending = yield* billing
        .upsertCustomer({
          id: "admitted-customer",
          upsertProviderCustomer: true,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Deferred.await(stopped);
      assert.isUndefined(closing.pollUnsafe());
      const refused = yield* billing.upsertCustomer({ id: "not-admitted" }).pipe(Effect.flip);
      assert.strictEqual(refused.code, "SERVICE_UNAVAILABLE");
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Fiber.join(pending), { id: "admitted-customer" });
      yield* Fiber.join(closing);
      assert.deepStrictEqual(yield* Deferred.await(observed), ["admitted-customer"]);
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("keeps owned storage open until active processor work finishes", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const observed = yield* Deferred.make<readonly string[]>();
      const transport = destinationTransport();
      const payment = transport.plugin.payment!;
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      const billing = yield* createSynza({
        storage: { type: "memory" },
        plans: [],
        plugins: [
          {
            ...transport.plugin,
            payment: {
              ...payment,
              prepare: (context) =>
                payment.prepare(context).pipe(
                  Effect.map((prepared) => ({
                    ...prepared,
                    processor: {
                      ready: Deferred.await(entered),
                      run: Effect.gen(function* () {
                        yield* Deferred.succeed(entered, undefined);
                        yield* Deferred.await(release);
                        const rows = yield* context.db
                          .all(context.app.synza_customers)
                          .pipe(Effect.orDie);
                        yield* Deferred.succeed(
                          observed,
                          rows.map((row) => row.customerId),
                        );
                      }),
                      stop: () => {
                        Deferred.doneUnsafe(stopped, Effect.void);
                      },
                    },
                  })),
                ),
            },
          },
        ],
      }).pipe(Scope.provide(scope));
      yield* billing.upsertCustomer({ id: "worker-customer" });
      yield* Effect.gen(function* () {
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(stopped);
        assert.isUndefined(closing.pollUnsafe());
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(closing);
        assert.deepStrictEqual(yield* Deferred.await(observed), ["worker-customer"]);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    }),
  );

  // @lat: [[storage#Resource ownership and Effect bridges]]
  it.effect.each(["effect", "promise"] as const)(
    "preserves startup failure and its claimed target after failed cleanup (%s)",
    (surface) =>
      Effect.gen(function* () {
        const path = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "synza-managed-close-"))),
          (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
        );
        const entries: unknown[] = [];
        const logger = Logger.make((entry) => {
          entries.push(entry.message);
        });
        const secret = "private_close_payload";
        const startupFailure = new SynzaError({
          code: "SERVICE_UNAVAILABLE",
          message: "Injected provider startup failure.",
        });
        const transport = destinationTransport();
        const options = {
          storage: { type: "sqlite" as const, path, blobs: "sqlite" as const },
          plans: [],
          plugins: [
            {
              ...transport.plugin,
              payment: {
                ...transport.plugin.payment!,
                prepare: Effect.fnUntraced(function* () {
                  // Native pooling exposes the already acquired facade for fault injection.
                  // The app and options are unchanged; no production test seam is needed.
                  const storage = createJazz({
                    app: managedApp,
                    permissions: managedPermissions,
                    store: sqlite({ path, blobs: "sqlite" }),
                  });
                  const nativeClose = storage.close.bind(storage);
                  storage.close = async () => {
                    await nativeClose();
                    throw new Error(secret);
                  };
                  return yield* Effect.fail(startupFailure);
                }),
              },
            },
          ],
        };
        const result =
          surface === "effect"
            ? yield* createSynza(options).pipe(
                Effect.asVoid,
                Effect.exit,
                Effect.provide(Logger.layer([logger])),
              )
            : yield* Effect.tryPromise({
                try: () => createPromiseSynza(options),
                catch: (cause) =>
                  cause instanceof SynzaError
                    ? cause
                    : new SynzaError({
                        code: "INTERNAL_ERROR",
                        message: "Unexpected Promise failure.",
                      }),
              }).pipe(Effect.asVoid, Effect.exit);
        assert.isTrue(Exit.isFailure(result));
        if (surface === "effect") {
          assert.lengthOf(entries, 1);
          assert.include(JSON.stringify(entries), "Billing storage cleanup failed.");
          assert.notInclude(JSON.stringify(entries), secret);
        }
        if (Exit.isFailure(result)) {
          assert.isTrue(
            result.cause.reasons.some(
              (reason) => reason._tag === "Fail" && reason.error === startupFailure,
            ),
          );
          if (surface === "effect") {
            assert.isTrue(
              result.cause.reasons.some(
                (reason) =>
                  reason._tag === "Die" &&
                  reason.defect instanceof Error &&
                  reason.defect.message === "Billing storage could not be closed.",
              ),
            );
          }
        }
        const duplicate = yield* createSynza({
          storage: { type: "sqlite", path, blobs: "sqlite" },
          plans: [],
          plugins: [transport.plugin],
        }).pipe(Effect.flip);
        assert.strictEqual(duplicate.code, "CONFLICT");
        assert.deepStrictEqual(transport.requests, []);
      }),
  );

  it.effect("rejects plugin tables absent from the packaged app before Stripe work", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-managed-extra-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const transport = destinationTransport();
      const error = yield* createSynza({
        storage: { type: "sqlite", path: join(directory, "unopened"), blobs: "sqlite" },
        plans: [],
        plugins: [
          transport.plugin,
          { id: "extra", tables: { extra_billing: billingTables.synza_customers } },
        ],
      }).pipe(Effect.flip);
      assert.strictEqual(error.code, "INVALID_INPUT");
      assert.deepStrictEqual(transport.requests, []);
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(directory)), []);
    }),
  );

  it("imports a managed billing server instance into a host route without Jazz setup", async () => {
    const root = new URL("../../../synza/src/index.ts", import.meta.url).href;
    const stripeModule = new URL("../../src/index.ts", import.meta.url).href;
    const directory = await mkdtemp(join(tmpdir(), "synza-standalone-"));
    const env = { ...process.env };
    delete env.JAZZ_APP_DIR;
    try {
      await writeFile(
        join(directory, "billingOptions.ts"),
        `
        import { stripe } from ${JSON.stringify(stripeModule)};
        import { createRequire } from "node:module";
        const Stripe = createRequire(${JSON.stringify(stripeModule)})("stripe");
        export const requests = [];
        const plugin = stripe({
          apiKey: "sk_test_binding",
          signingSecret: "whsec_binding",
          stripeConfig: {
            maxNetworkRetries: 0,
            httpClient: Stripe.createFetchHttpClient(async (input) => {
              const path = new URL(input).pathname;
              requests.push(path);
              return new Response(JSON.stringify(
                path === "/v1/account" ? { id: "acct_binding" }
                : path === "/v1/balance" ? { livemode: false, available: [], pending: [] }
                : { error: { message: "Unexpected provider request." } }
              ), { status: 200, headers: { "content-type": "application/json" } });
            }),
          },
        });
        export const billingOptions = { plans: [], plugins: [plugin] };
      `,
      );
      await writeFile(
        join(directory, "billing.ts"),
        `
        import { createSynza } from ${JSON.stringify(root)};
        import { billingOptions } from "./billingOptions.ts";
        export const billing = await createSynza({
          ...billingOptions, storage: { type: "memory" },
        });
      `,
      );
      await writeFile(
        join(directory, "route.ts"),
        `
        import { billing } from "./billing.ts";
        export const GET = (request: Request) => billing.handler(request);
      `,
      );
      const billingModule = pathToFileURL(join(directory, "billing.ts")).href;
      const routeModule = pathToFileURL(join(directory, "route.ts")).href;
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import { billing } from ${JSON.stringify(billingModule)};
        import { requests } from ${JSON.stringify(pathToFileURL(join(directory, "billingOptions.ts")).href)};
        import { GET } from ${JSON.stringify(routeModule)};
        try {
          await billing.upsertCustomer({ id: "standalone-customer" });
          const customer = await billing.getCustomer({ id: "standalone-customer" });
          const response = await GET(new Request("https://host.example/synza/api/subscribe"));
          console.log("RESULT " + JSON.stringify({
            customerId: customer?.id, requests: requests.sort(),
            status: response.status, allow: response.headers.get("allow"),
            code: (await response.json()).code,
          }));
        } finally {
          await billing.close();
        }
      `,
        ],
        {
          cwd: directory,
          env,
        },
      );
      const result = stdout.split("\n").find((line) => line.startsWith("RESULT "));
      assert.isDefined(result);
      assert.deepStrictEqual(JSON.parse(result!.slice("RESULT ".length)), {
        customerId: "standalone-customer",
        requests: ["/v1/account", "/v1/balance"],
        status: 405,
        allow: "POST",
        code: "METHOD_NOT_ALLOWED",
      });
      assert.deepStrictEqual((await readdir(directory)).sort(), [
        "billing.ts",
        "billingOptions.ts",
        "route.ts",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
describe("Promise host shutdown", () => {
  it("closes billing without closing supplied Jazz", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { jazz, app, billingApp } = yield* openHost(mixedTables);
          const transport = destinationTransport();
          const billing = yield* Effect.promise(() =>
            createPromiseSynza({
              storage: jazz,
              app: billingApp,
              plans: [],
              plugins: [transport.plugin],
            }),
          );
          yield* Effect.promise(() => billing.close());
          assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
          const replacement = yield* Effect.promise(() =>
            createPromiseSynza({
              storage: jazz,
              app: billingApp,
              plans: [],
              plugins: [transport.plugin],
            }),
          );
          yield* Effect.promise(() => replacement.close());
        }),
      ),
    );
  });

  it("drains admitted work once, closes managed storage, and removes its registration", async () => {
    const path = await mkdtemp(join(tmpdir(), "synza-host-shutdown-"));
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const stopped = Deferred.makeUnsafe<void>();
    const transport = destinationTransport();
    const payment = transport.plugin.payment!;
    let shutdown: (() => Promise<void>) | undefined;
    let unregistered = 0;
    const billing = await createPromiseSynza({
      storage: { type: "sqlite", path, blobs: "sqlite" },
      plans: [],
      plugins: [
        {
          ...transport.plugin,
          payment: {
            ...payment,
            prepare: (context) =>
              payment.prepare(context).pipe(
                Effect.map((prepared) => ({
                  ...prepared,
                  integration: {
                    ...prepared.integration,
                    customerProvider: {
                      ...prepared.integration.customerProvider,
                      synchronize: Effect.fnUntraced(function* () {
                        yield* Deferred.succeed(entered, undefined);
                        yield* Deferred.await(release);
                        const rows = yield* context.db
                          .all(context.app.synza_customers)
                          .pipe(Effect.orDie);
                        assert.deepStrictEqual(
                          rows.map((row) => row.customerId),
                          ["drained"],
                        );
                      }),
                    },
                  },
                  processor: {
                    ...prepared.processor,
                    stop: () => {
                      Deferred.doneUnsafe(stopped, Effect.void);
                      prepared.processor.stop();
                    },
                  },
                })),
              ),
          },
        },
      ],
      onShutdown: (cleanup) => {
        shutdown = cleanup;
        return () => {
          unregistered++;
        };
      },
    });
    try {
      assert.isFunction(shutdown);
      const pending = billing.upsertCustomer({ id: "drained", upsertProviderCustomer: true });
      await Effect.runPromise(Deferred.await(entered));
      const closing = billing.close();
      assert.strictEqual(closing, shutdown!());
      assert.strictEqual(shutdown!(), closing);
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await Effect.runPromise(Deferred.await(stopped));
      assert.isFalse(closed);
      await rejects(() => billing.upsertCustomer({ id: "refused" }), {
        code: "SERVICE_UNAVAILABLE",
      });
      Deferred.doneUnsafe(release, Effect.void);
      assert.deepStrictEqual(await pending, { id: "drained" });
      await closing;
      assert.strictEqual(unregistered, 1);
      const scope = Scope.makeUnsafe();
      try {
        const reopened = await Effect.runPromise(
          createSynza({
            storage: { type: "sqlite", path, blobs: "sqlite" },
            plans: [],
            plugins: [transport.plugin],
          }).pipe(Scope.provide(scope)),
        );
        assert.strictEqual(
          (await Effect.runPromise(reopened.getCustomer({ id: "drained" })))?.id,
          "drained",
        );
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    } finally {
      Deferred.doneUnsafe(release, Effect.void);
      await shutdown?.();
      await rm(path, { recursive: true, force: true });
    }
  });

  it("rejects creation without opening storage when the host is already stopping", async () => {
    const directory = await mkdtemp(join(tmpdir(), "synza-stopping-"));
    const transport = destinationTransport();
    let closing: Promise<void> | undefined;
    let unregistered = 0;
    try {
      await rejects(
        () =>
          createPromiseSynza({
            storage: { type: "sqlite", path: join(directory, "unopened"), blobs: "sqlite" },
            plans: [],
            plugins: [transport.plugin],
            onShutdown: (cleanup) => {
              closing = cleanup();
              return () => {
                unregistered++;
              };
            },
          }),
        { code: "SERVICE_UNAVAILABLE" },
      );
      await closing;
      assert.strictEqual(unregistered, 1);
      assert.deepStrictEqual(transport.requests, []);
      assert.deepStrictEqual(await readdir(directory), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("interrupts pending startup and awaits cleanup without closing supplied Jazz", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { jazz, app, billingApp } = yield* openHost(mixedTables);
          const entered = Deferred.makeUnsafe<void>();
          const cleanupEntered = yield* Deferred.make<void>();
          const releaseCleanup = yield* Deferred.make<void>();
          const transport = destinationTransport();
          let shutdown: (() => Promise<void>) | undefined;
          let released = false;
          let unregistered = 0;
          const starting = createPromiseSynza({
            storage: jazz,
            app: billingApp,
            plans: [],
            plugins: [
              {
                ...transport.plugin,
                payment: {
                  ...transport.plugin.payment!,
                  prepare: () =>
                    Effect.acquireRelease(Deferred.succeed(entered, undefined), () =>
                      Effect.gen(function* () {
                        yield* Deferred.succeed(cleanupEntered, undefined);
                        yield* Deferred.await(releaseCleanup);
                        released = true;
                      }),
                    ).pipe(Effect.andThen(Effect.never)),
                },
              },
            ],
            onShutdown: (cleanup) => {
              shutdown = cleanup;
              return () => {
                unregistered++;
              };
            },
          });
          const rejected = rejects(() => starting, { code: "SERVICE_UNAVAILABLE" });
          yield* Deferred.await(entered);
          assert.isFunction(shutdown);
          yield* Effect.gen(function* () {
            const closing = shutdown!();
            let settled = false;
            void closing.then(
              () => {
                settled = true;
              },
              () => {
                settled = true;
              },
            );
            yield* Deferred.await(cleanupEntered);
            assert.isFalse(settled);
            assert.isFalse(released);
            yield* Deferred.succeed(releaseCleanup, undefined);
            yield* Effect.promise(() => closing);
            assert.isTrue(released);
            assert.strictEqual(unregistered, 1);
            yield* Effect.promise(() => rejected);
            assert.deepStrictEqual(transport.requests, []);
            assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
          }).pipe(Effect.ensuring(Deferred.succeed(releaseCleanup, undefined)));
        }),
      ),
    );
  });

  it("keeps a captured shutdown callback safe after registration fails", async () => {
    const transport = destinationTransport();
    let shutdown: (() => Promise<void>) | undefined;
    await rejects(
      () =>
        createPromiseSynza({
          storage: { type: "memory" },
          plans: [],
          plugins: [transport.plugin],
          onShutdown: (cleanup) => {
            shutdown = cleanup;
            throw new Error("private_registration_payload");
          },
        }),
      { code: "SERVICE_UNAVAILABLE", message: "Host shutdown registration failed." },
    );
    assert.isFunction(shutdown);
    await shutdown!();
    assert.deepStrictEqual(transport.requests, []);
  });

  it("removes registration after failed startup and keeps its callback safe", async () => {
    const transport = destinationTransport(true);
    let shutdown: (() => Promise<void>) | undefined;
    let unregistered = 0;
    await rejects(
      () =>
        createPromiseSynza({
          storage: { type: "memory" },
          plans: [],
          plugins: [transport.plugin],
          onShutdown: (cleanup) => {
            shutdown = cleanup;
            return () => {
              unregistered++;
            };
          },
        }),
      { code: "SERVICE_UNAVAILABLE" },
    );
    assert.isFunction(shutdown);
    assert.strictEqual(unregistered, 1);
    const requests = [...transport.requests];
    await shutdown!();
    await shutdown!();
    assert.strictEqual(unregistered, 1);
    assert.deepStrictEqual(transport.requests, requests);
  });

  it("reports unregister failure without replacing the startup failure or leaking its payload", async () => {
    const transport = destinationTransport();
    const startupFailure = new SynzaError({
      code: "SERVICE_UNAVAILABLE",
      message: "Injected startup failure.",
    });
    const entries: unknown[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => {
      entries.push(args);
    });
    const error = vi.spyOn(console, "error").mockImplementation((...args) => {
      entries.push(args);
    });
    try {
      await rejects(
        () =>
          createPromiseSynza({
            storage: { type: "memory" },
            plans: [],
            plugins: [
              {
                ...transport.plugin,
                payment: {
                  ...transport.plugin.payment!,
                  prepare: () => Effect.fail(startupFailure),
                },
              },
            ],
            onShutdown: () => () => {
              throw new Error("private_unregister_payload");
            },
          }),
        (cause) => {
          assert.strictEqual(cause, startupFailure);
          return true;
        },
      );
      assert.include(JSON.stringify(entries), "Host shutdown registration cleanup failed.");
      assert.notInclude(JSON.stringify(entries), "private_unregister_payload");
      assert.deepStrictEqual(transport.requests, []);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("releases managed resources before replaying registration removal failure", async () => {
    const path = await mkdtemp(join(tmpdir(), "synza-unregister-failure-"));
    const transport = destinationTransport();
    let shutdown: (() => Promise<void>) | undefined;
    let attempts = 0;
    let preparedReleased = false;
    let unregisterObservedRelease = false;
    const billing = await createPromiseSynza({
      storage: { type: "sqlite", path, blobs: "sqlite" },
      plans: [],
      plugins: [
        {
          ...transport.plugin,
          payment: {
            ...transport.plugin.payment!,
            prepare: Effect.fnUntraced(function* (context) {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  preparedReleased = true;
                }),
              );
              return yield* transport.plugin.payment!.prepare(context);
            }),
          },
        },
      ],
      onShutdown: (cleanup) => {
        shutdown = cleanup;
        return () => {
          attempts++;
          unregisterObservedRelease = preparedReleased;
          throw new Error("private_unregister_payload");
        };
      },
    });
    try {
      assert.isFunction(shutdown);
      await billing.upsertCustomer({ id: "retained" });
      const closing = billing.close();
      await rejects(() => closing, {
        code: "INTERNAL_ERROR",
        message: "Host shutdown registration could not be removed.",
      });
      assert.strictEqual(shutdown!(), closing);
      await rejects(() => shutdown!(), { code: "INTERNAL_ERROR" });
      assert.strictEqual(attempts, 1);
      assert.isTrue(unregisterObservedRelease);
      await rejects(() => billing.getCustomer({ id: "closed" }), { code: "SERVICE_UNAVAILABLE" });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const reopened = yield* createSynza({
              storage: { type: "sqlite", path, blobs: "sqlite" },
              plans: [],
              plugins: [transport.plugin],
            });
            assert.strictEqual((yield* reopened.getCustomer({ id: "retained" }))?.id, "retained");
          }),
        ),
      );
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });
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

  it.effect("rejects duplicate supplied-Jazz acquisition without closing the host database", () =>
    Effect.gen(function* () {
      const { jazz, app, billingApp } = yield* openHost(mixedTables);
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      const first = destinationTransport();
      const second = destinationTransport();
      const billing = yield* createSynza({
        storage: jazz,
        app: billingApp,
        plans: [],
        plugins: [first.plugin],
      }).pipe(Scope.provide(scope));
      const duplicate = yield* createSynza({
        storage: jazz,
        app: billingApp,
        plans: [],
        plugins: [second.plugin],
      }).pipe(Effect.flip);
      assert.strictEqual(duplicate.code, "CONFLICT");
      assert.deepStrictEqual(second.requests, []);
      yield* billing.upsertCustomer({ id: "host-customer" });
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* Effect.promise(() => jazz.db.all(app.host_notes)), []);
      const reopened = yield* createSynza({
        storage: jazz,
        app: billingApp,
        plans: [],
        plugins: [second.plugin],
      });
      assert.strictEqual(
        (yield* reopened.getCustomer({ id: "host-customer" }))?.id,
        "host-customer",
      );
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
