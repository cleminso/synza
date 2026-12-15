import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { plan } from "synza/catalog";
import type { Plan } from "synza/catalog";

import { catalogProvider } from "#catalog/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { publishCatalog } from "../../../synza/src/catalog/publication.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const pack = plan({ id: "pack", prices: [{ amount: 1 }] });
const database = memoryDatabase({ app, permissions });
function push(db: JazzDb, client: Stripe, declaration: Plan = pack) {
  return publishCatalog(
    {
      db,
      tables: app,
      storage: { type: "memory", appId: "test" },
      destination: "test",
      provider: catalogProvider(app, client),
    },
    [declaration],
    "usd",
    { approve: () => true },
  );
}

// @lat: [[catalogPublication#Verification examples]]
it.effect.each(["same version", "new version", "established Product"])(
  "delayed Price respects the winning mapping: %s",
  (scenario) =>
    Effect.gen(function* () {
      const changed = scenario === "new version";
      const established = scenario === "established Product";
      const db = yield* database;
      const gate = yield* Deferred.make<() => void>();
      const products = new Set<string>();
      const client = (id: string) =>
        stripeClient(async (method, path, body) => {
          if (path === "/v1/products") return Response.json({ id: `prod_${id}` });
          if (path === "/v1/products/prod_seed")
            return Response.json({ id: "prod_seed", name: "pack" });
          assert.strictEqual(method, "POST");
          const product = body.get("product")!;
          products.add(product);
          if (id === "late")
            await new Promise<void>((resolve) => {
              Deferred.doneUnsafe(gate, Effect.succeed(resolve));
            });
          return Response.json({ id });
        });
      if (established) {
        const seed = yield* push(db, client("seed"), { ...pack, group: "seed" });
        assert.strictEqual(seed.status, "complete");
        products.clear();
      }
      const slow = yield* Effect.forkChild(push(db, client("late")));
      const release = yield* Deferred.await(gate);
      const first = yield* push(db, client("winner"), changed ? { ...pack, group: "other" } : pack);
      release();
      const late = yield* Fiber.join(slow);
      assert.strictEqual(first.status, "complete");
      if (changed) assert.strictEqual(late.status, "partial");
      else assert.include(["partial", "complete"], late.status);
      assert.sameMembers([...products], established ? ["prod_seed"] : ["prod_late", "prod_winner"]);
      const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
      const [original, successor] = established ? versions.slice(1) : versions;
      const winner = changed ? successor : original;
      assert.deepInclude(first.versions[0], {
        planVersionId: winner.id,
        version: changed || established ? 2n : 1n,
      });
      assert.deepInclude(late.versions[0], {
        planVersionId: original.id,
        version: established ? 2n : 1n,
        ready: !changed,
      });
      assert.strictEqual(late.versions[0].status, late.status === "complete" ? "ready" : "failed");
      const rows = yield* db.all(app.synza_stripe_plan);
      assert.sameDeepMembers(
        rows.map((row) => [row.planVersionId, row.stripeProductId, row.stripePriceId]),
        established
          ? [
              [versions[0].id, "prod_seed", "seed"],
              [winner.id, "prod_seed", "winner"],
            ]
          : [[winner.id, "prod_winner", "winner"]],
      );
      const activity = yield* db.all(app.synza_activity_log);
      assert.sameMembers(
        activity.map((row) => row.planVersionId),
        rows.map((row) => row.planVersionId),
      );
    }),
);

// @lat: [[storage#Activity acceptance]]
it.effect("an activity insert failure rejects the final mapping, not the retained terms", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const blocked: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          body({
            ...tx,
            insert: (table, data, options) => {
              if (table._table === app.synza_activity_log._table)
                return Effect.fail(
                  new JazzError({ operation: "insert", cause: "activity unavailable" }),
                );
              return tx.insert(table, data, options);
            },
          }),
        ),
    };
    const products: string[] = [];
    const client = stripeClient((_, path, body) => {
      if (path === "/v1/products") return Response.json({ id: `prod_${products.length + 1}` });
      const product = body.get("product");
      assert(product !== null);
      products.push(product);
      return Response.json({ id: `price_${products.length}` });
    });
    const result = yield* push(blocked, client);
    assert.strictEqual(result.status, "partial");
    assert.deepInclude(result.versions[0], { status: "failed", ready: false, version: 1n });
    const retained = yield* db.all(app.synza_plan_version);
    const mappings = yield* db.all(app.synza_stripe_plan);
    const activity = yield* db.all(app.synza_activity_log);
    assert.lengthOf(retained, 1);
    assert.isEmpty(mappings);
    assert.isEmpty(activity);
    const retry = yield* push(db, client);
    assert.deepStrictEqual(products, ["prod_1", "prod_2"]);
    assert.deepInclude(retry.versions[0], { status: "ready", planVersionId: retained[0].id });
    const accepted = yield* db.all(app.synza_stripe_plan);
    const events = yield* db.all(app.synza_activity_log);
    assert.lengthOf(accepted, 1);
    assert.deepInclude(accepted[0], {
      planVersionId: retained[0].id,
      stripeProductId: "prod_2",
      stripePriceId: "price_2",
      billingInterval: "once",
      billingIntervalCount: null,
    });
    assert.lengthOf(events, 1);
    assert.deepInclude(events[0], {
      kind: "catalog.plan_version_published",
      planVersionId: retained[0].id,
    });
  }),
);

// @lat: [[catalogPublication#Verification examples]]
it.effect.each(["retention", "mapping"] as const)(
  "losing the %s verdict preserves private evidence and prevents replacement",
  (stage) =>
    Effect.gen(function* () {
      const db = yield* database;
      const failure = new JazzError({
        operation: "serializableTransaction",
        cause: "private verdict detail",
      });
      let injected = false;
      const lost: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (injected)
                  return yield* new JazzError({
                    operation: "serializableTransaction",
                    cause: "readiness check lost",
                  });
                const readRows =
                  stage === "retention"
                    ? db.all(app.synza_plan_version)
                    : db.all(app.synza_stripe_plan);
                const rows = yield* readRows;
                if (!rows.length) return;
                injected = true;
                return yield* failure;
              }),
            ),
          ),
      };
      let productCreates = 0;
      const priceProducts: string[] = [];
      const client = stripeClient((method, path, body) => {
        if (path === "/v1/products") return Response.json({ id: `prod_${++productCreates}` });
        if (path === "/v1/products/prod_1") return Response.json({ id: "prod_1", name: "pack" });
        if (method === "POST") priceProducts.push(body.get("product")!);
        return Response.json({ id: "accepted" });
      });
      const interrupted = yield* push(lost, client);
      assert.strictEqual(interrupted.status, "uncertain");
      // @lat: [[boundaries#Failures and diagnostics]]
      const [version] = interrupted.versions;
      assert(version.status === "uncertain" && Redacted.isRedacted(version.cause));
      assert.strictEqual(Redacted.value(version.cause), failure);
      assert.strictEqual(version.ready, "unknown");
      assert.notInclude(
        JSON.stringify(version, (_, value) => (typeof value === "bigint" ? String(value) : value)),
        "private verdict detail",
      );
      const retained = yield* db.all(app.synza_plan_version);
      assert.lengthOf(retained, 1);
      assert.strictEqual(version.planVersionId, retained[0].id);
      const accepted = yield* db.all(app.synza_stripe_plan);
      const activity = yield* db.all(app.synza_activity_log);
      if (stage === "retention") {
        assert.strictEqual(productCreates, 0);
        assert.isEmpty(priceProducts);
        assert.isEmpty(accepted);
        assert.isEmpty(activity);
      } else {
        assert.lengthOf(accepted, 1);
        assert.lengthOf(activity, 1);
        assert.deepInclude(accepted[0], {
          planVersionId: version.planVersionId,
          stripePriceId: "accepted",
          stripeProductId: "prod_1",
        });
        assert.deepInclude(activity[0], {
          planVersionId: version.planVersionId,
          kind: "catalog.plan_version_published",
        });
      }
      const retried = yield* push(db, client);
      assert.strictEqual(retried.status, "complete");
      assert.deepInclude(retried.versions[0], { planVersionId: version.planVersionId });
      assert.strictEqual(productCreates, 1);
      assert.deepStrictEqual(priceProducts, ["prod_1"]);
      if (stage === "mapping") {
        assert.deepStrictEqual(yield* db.all(app.synza_stripe_plan), accepted);
        assert.deepStrictEqual(yield* db.all(app.synza_activity_log), activity);
      }
    }),
);
