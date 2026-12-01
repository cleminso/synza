import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Logger } from "effect";
import { createJazz, memory, remote, sqlite } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { plan } from "synza";
import { acceptReadyVersions, retainCatalogVersions } from "synza/effect";
import { acquirePublicationStorage } from "synza/plugin";
import { billingTables } from "synza/schema";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "synza-publication-storage-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);
const payment = { loadApp: async () => ({ app, permissions }) };
const modes = ["managed", "native"] as const;
const target = (mode: (typeof modes)[number], path: string) =>
  mode === "managed"
    ? { type: "sqlite" as const, path, blobs: "sqlite" as const }
    : { app, permissions, store: sqlite({ path, blobs: "sqlite" }) };

// @lat: [[publishCatalog#Goal and invocation]]
// @lat: [[storage#Database sharing and connections]]
// @lat: [[storage#Resource ownership and Effect bridges]]
describe("Publication storage acquisition", () => {
  it.live.each(modes)("reopens accepted catalog state after owned %s cleanup", (mode) =>
    Effect.gen(function* () {
      const path = yield* temporaryDirectory;
      const selected = target(mode, path);
      let closed = false;
      const accepted = yield* Effect.scoped(
        Effect.gen(function* () {
          const storage = yield* acquirePublicationStorage(selected, billingTables, payment);
          assert.strictEqual(storage.app, app);
          const nativeClose = storage.jazz.close.bind(storage.jazz);
          storage.jazz.close = async () => {
            await nativeClose();
            closed = true;
          };
          const db = Jazz.fromDb(storage.jazz.db);
          const versions = yield* retainCatalogVersions(db, app, {
            plans: [plan({ id: "free", includes: [] })],
          });
          yield* acceptReadyVersions(db, app, versions, () =>
            Effect.die(new Error("Free publication must not request paid evidence.")),
          );
          const products = yield* db.all(app.synza_products);
          assert.lengthOf(products, 1);
          const product = products[0]!;
          assert.isNotNull(product.publishedAt);
          const duplicate = yield* acquirePublicationStorage(
            target(mode === "managed" ? "native" : "managed", join(path, ".")),
            billingTables,
            payment,
          ).pipe(Effect.flip);
          assert.strictEqual(duplicate.code, "CONFLICT");
          return { id: product.id, version: product.version, publishedAt: product.publishedAt };
        }),
      );
      assert.isTrue(closed, "Scope completion must await native close.");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reopened = yield* acquirePublicationStorage(selected, billingTables, payment);
          const products = yield* Jazz.fromDb(reopened.jazz.db).all(app.synza_products);
          assert.lengthOf(products, 1);
          assert.strictEqual(products[0]!.planId, "free");
          assert.deepStrictEqual(
            {
              id: products[0]!.id,
              version: products[0]!.version,
              publishedAt: products[0]!.publishedAt,
            },
            accepted,
          );
        }),
      );
    }),
  );

  it.live.each(modes)("checks %s compatibility before opening the target", (mode) =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const path = join(directory, "unopened");
      const failure = yield* acquirePublicationStorage(
        target(mode, path),
        { ...billingTables, absent_billing_table: billingTables.synza_customers },
        payment,
      ).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(failure.code, "INVALID_INPUT");
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(directory)), []);
      yield* acquirePublicationStorage(target(mode, path), billingTables, payment).pipe(
        Effect.scoped,
      );
    }),
  );

  it.live("loads the package app for managed storage but not for native options", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const unavailable = {
        loadApp: async (): Promise<never> => {
          throw new Error("Package app is unavailable.");
        },
      };
      const failure = yield* acquirePublicationStorage(
        target("managed", join(directory, "managed")),
        billingTables,
        unavailable,
      ).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(failure.code, "SERVICE_UNAVAILABLE");
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(directory)), []);
      yield* acquirePublicationStorage(
        target("native", join(directory, "native")),
        billingTables,
        unavailable,
      ).pipe(Effect.scoped);
    }),
  );

  it.live.each(modes)("creates independent %s memory connections", (mode) =>
    Effect.gen(function* () {
      const selected =
        mode === "managed" ? { type: "memory" as const } : { app, permissions, store: memory() };
      const first = yield* acquirePublicationStorage(selected, billingTables, payment);
      const second = yield* acquirePublicationStorage(
        mode === "managed" ? selected : { app, permissions, store: memory() },
        billingTables,
        payment,
      );
      assert.notStrictEqual(first.jazz, second.jazz);
      yield* retainCatalogVersions(Jazz.fromDb(first.jazz.db), app, {
        plans: [plan({ id: "first-only", includes: [] })],
      });
      assert.deepStrictEqual(yield* Jazz.fromDb(second.jazz.db).all(app.synza_products), []);
    }),
  );

  it.live("rejects normalized remote aliases before opening another connection", () =>
    Effect.gen(function* () {
      const store = remote({
        url: "https://billing.invalid:443/tenant/",
        appId: "publication-remote-alias",
        secret: "synthetic-remote-secret",
      });
      // Keep ownership checks real without connecting this test to an external core.
      store.open = (context) => memory().open(context);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* acquirePublicationStorage(
            { app, permissions, store },
            billingTables,
            payment,
          );
          yield* retainCatalogVersions(Jazz.fromDb(first.jazz.db), app, {
            plans: [plan({ id: "retained", includes: [] })],
          });
          for (const mode of modes) {
            const config = {
              url: "https://BILLING.invalid/tenant///",
              appId: store.appId,
              backendCredential: () => {
                throw new Error("A duplicate target must not contact the core.");
              },
            };
            const duplicate = yield* acquirePublicationStorage(
              mode === "managed"
                ? { type: "remote", ...config }
                : { app, permissions, store: remote(config) },
              billingTables,
              payment,
            ).pipe(Effect.flip);
            assert.strictEqual(duplicate.code, "CONFLICT");
          }
          const products = yield* Jazz.fromDb(first.jazz.db).all(app.synza_products);
          assert.deepStrictEqual(
            products.map((product) => product.planId),
            ["retained"],
          );
        }),
      );
      yield* acquirePublicationStorage({ app, permissions, store }, billingTables, payment).pipe(
        Effect.scoped,
      );
    }),
  );

  it.live.each(modes)("releases %s storage after readiness failure", (mode) =>
    Effect.gen(function* () {
      const path = yield* temporaryDirectory;
      const invalidPermissions = {
        ...permissions,
        tables: {
          ...permissions.tables,
          synza_customers: {
            ...permissions.tables.synza_customers,
            read: "unknown_permission_function()",
          },
        },
      };
      const selected =
        mode === "managed"
          ? target(mode, path)
          : { app, permissions: invalidPermissions, store: sqlite({ path, blobs: "sqlite" }) };
      const nativeJazz = createJazz({
        app,
        permissions: invalidPermissions,
        store: sqlite({ path, blobs: "sqlite" }),
      });
      const nativeClose = nativeJazz.close.bind(nativeJazz);
      let closed = false;
      nativeJazz.close = async () => {
        await nativeClose();
        closed = true;
      };
      yield* Effect.addFinalizer(() => Effect.promise(() => nativeClose()));
      const failure = yield* acquirePublicationStorage(selected, billingTables, {
        loadApp: async () => ({ app, permissions: invalidPermissions }),
      }).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(failure.code, "SERVICE_UNAVAILABLE");
      assert.isTrue(closed, "Readiness failure must await native close.");
      yield* acquirePublicationStorage(target(mode, path), billingTables, payment).pipe(
        Effect.scoped,
      );
    }),
  );

  it.live.each(modes)("closes %s storage when readiness is cancelled", (mode) =>
    Effect.gen(function* () {
      const path = yield* temporaryDirectory;
      const entered = yield* Deferred.make<void>();
      // Reuse the native pooled facade only to inject a pending readiness boundary.
      const nativeJazz = createJazz({ app, permissions, store: sqlite({ path, blobs: "sqlite" }) });
      const originalReady = nativeJazz.ready.bind(nativeJazz);
      const nativeClose = nativeJazz.close.bind(nativeJazz);
      let closed = false;
      nativeJazz.close = async () => {
        await nativeClose();
        closed = true;
      };
      nativeJazz.ready = () => {
        Deferred.doneUnsafe(entered, Effect.void);
        return new Promise<never>(() => {});
      };
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          nativeJazz.ready = originalReady;
          await nativeClose();
        }),
      );
      const opening = yield* acquirePublicationStorage(
        target(mode, path),
        billingTables,
        payment,
      ).pipe(Effect.scoped, Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(opening);
      const result = yield* Fiber.await(opening);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterrupts(result.cause));
      assert.isTrue(closed, "Readiness cancellation must await native close.");
      nativeJazz.ready = originalReady;
      yield* acquirePublicationStorage(target(mode, path), billingTables, payment).pipe(
        Effect.scoped,
      );
    }),
  );

  it.live.each(modes)("closes ready %s storage after publication work fails", (mode) =>
    Effect.gen(function* () {
      const path = yield* temporaryDirectory;
      const failure = new Error("Publication work failed.");
      let closed = false;
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const storage = yield* acquirePublicationStorage(
            target(mode, path),
            billingTables,
            payment,
          );
          const nativeClose = storage.jazz.close.bind(storage.jazz);
          storage.jazz.close = async () => {
            await nativeClose();
            closed = true;
          };
          return yield* Effect.fail(failure);
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(result, failure);
      assert.isTrue(closed, "Failed publication work must await native close.");
      yield* acquirePublicationStorage(target(mode, path), billingTables, payment).pipe(
        Effect.scoped,
      );
    }),
  );

  it.live.each(modes)("closes ready %s storage after publication work is interrupted", (mode) =>
    Effect.gen(function* () {
      const path = yield* temporaryDirectory;
      const entered = yield* Deferred.make<void>();
      let closed = false;
      const operation = yield* Effect.scoped(
        Effect.gen(function* () {
          const storage = yield* acquirePublicationStorage(
            target(mode, path),
            billingTables,
            payment,
          );
          const nativeClose = storage.jazz.close.bind(storage.jazz);
          storage.jazz.close = async () => {
            await nativeClose();
            closed = true;
          };
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(operation);
      const result = yield* Fiber.await(operation);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterrupts(result.cause));
      assert.isTrue(closed, "Publication interruption must await native close.");
      yield* acquirePublicationStorage(target(mode, path), billingTables, payment).pipe(
        Effect.scoped,
      );
    }),
  );

  it.live.each(modes)("preserves %s readiness and cleanup failures and retains the claim", (mode) =>
    Effect.gen(function* () {
      const path = yield* temporaryDirectory;
      const entries: unknown[] = [];
      const secret = "private_native_storage_payload";
      const nativeJazz = createJazz({ app, permissions, store: sqlite({ path, blobs: "sqlite" }) });
      const originalClose = nativeJazz.close.bind(nativeJazz);
      const originalReady = nativeJazz.ready.bind(nativeJazz);
      nativeJazz.ready = async () => {
        throw new Error(secret);
      };
      nativeJazz.close = async () => {
        await originalClose();
        throw new Error(secret);
      };
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          nativeJazz.ready = originalReady;
          nativeJazz.close = originalClose;
          await originalClose();
        }),
      );
      const result = yield* acquirePublicationStorage(
        target(mode, path),
        billingTables,
        payment,
      ).pipe(
        Effect.scoped,
        Effect.exit,
        Effect.provide(Logger.layer([Logger.make((entry) => entries.push(entry.message))])),
      );
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) {
        // Effect promotes typed failures to defects when scope cleanup also defects.
        // Preserve the original error, not a particular combined-cause representation.
        const errors = result.cause.reasons.map((reason) =>
          reason._tag === "Fail" ? reason.error : reason._tag === "Die" ? reason.defect : undefined,
        );
        assert.isTrue(
          errors.some(
            (error) => error instanceof Error && error.message === "Jazz could not be initialized.",
          ),
        );
        assert.isTrue(
          errors.some(
            (error) =>
              error instanceof Error && error.message === "Billing storage could not be closed.",
          ),
        );
        assert.notInclude(Cause.pretty(result.cause), secret);
      }
      assert.include(JSON.stringify(entries), "Billing storage cleanup failed.");
      assert.notInclude(JSON.stringify(entries), secret);
      const duplicate = yield* acquirePublicationStorage(
        target(mode === "managed" ? "native" : "managed", path),
        billingTables,
        payment,
      ).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(duplicate.code, "CONFLICT");
    }),
  );
});
