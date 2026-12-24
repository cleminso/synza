import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { plan } from "synza/catalog";
import type { Plan } from "synza/catalog";

import { catalogProvider } from "#catalog/publication.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { resolveOffer } from "../../../synza/src/catalog/offers.ts";
import { syncCatalog } from "../../../synza/src/catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const pack = plan({ id: "pack", prices: [{ amount: 1 }] });
const database = memoryDatabase({ app, permissions });

// @lat: [[catalogPublication#Verification examples]]
it.effect("two backends agree on commercial identity and numbering without shared Features", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    for (const identical of [true, false]) {
      const a = plan({ id: identical ? "same" : "distinct", group: "a" });
      const b = { ...a, group: identical ? "a" : "b", default: true };
      let winnerId: string | undefined;
      const compete = Effect.gen(function* () {
        const winner = yield* acceptVersion(
          right,
          app,
          prepareCatalog([b], "usd").entries[0],
          "usd",
        );
        assert.strictEqual(winner.version, 1n);
        winnerId = winner.planVersionId;
      });
      const racing = beforeFirstCommit(left, compete);
      const retried = yield* acceptVersion(
        racing,
        app,
        prepareCatalog([a], "usd").entries[0],
        "usd",
      );
      const rows = yield* right.all(
        app.synza_plan_version.where({ planId: a.id }).orderBy("version"),
      );
      assert.deepStrictEqual(
        rows.map((r) => [r.version, r.groupId]),
        identical
          ? [[1n, "a"]]
          : [
              [1n, "b"],
              [2n, "a"],
            ],
      );
      assert.strictEqual(winnerId, rows[0].id);
      const expected = rows[identical ? 0 : 1];
      assert.strictEqual(retried.planVersionId, expected.id);
      assert.strictEqual(retried.version, expected.version);
    }
  }),
);
function push(db: JazzDb, client: Stripe, declaration: Plan = pack) {
  const catalog = prepareCatalog([declaration], "usd");
  return syncCatalog({
    db,
    tables: app,
    storage: { type: "memory", appId: "test" },
    destination: "test",
    provider: { catalog: catalogProvider({ db, tables: app, stripe: client }) },
    catalog,
  });
}

// @lat: [[catalogPublication#Verification examples]]
it.effect.each(["same version", "new version", "established Product"])(
  "delayed Price respects the winning mapping: %s",
  (scenario) =>
    Effect.gen(function* () {
      const changed = scenario === "new version";
      const established = scenario === "established Product";
      const { left: db, right } = yield* authorityClients({ app, permissions });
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
        const seed = yield* push(db, client("seed"), plan({ id: "pack", prices: [{ amount: 2 }] }));
        assert.isEmpty(seed.warnings);
        products.clear();
      }
      const slow = yield* Effect.forkChild(push(db, client("late")));
      const release = yield* Deferred.await(gate);
      const first = yield* push(
        right,
        client("winner"),
        changed ? { ...pack, group: "other" } : pack,
      );
      release();
      assert.isEmpty(first.warnings);
      if (changed) yield* Fiber.join(slow);
      else
        assert.strictEqual(
          Redacted.value((yield* Effect.flip(Fiber.join(slow))).cause)._tag,
          "PriceReferenceConflict",
        );
      assert.sameMembers([...products], established ? ["prod_seed"] : ["prod_late", "prod_winner"]);
      const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
      const [original, successor] = established ? versions.slice(1) : versions;
      const winner = changed ? successor : original;
      assert.strictEqual(winner.version, changed || established ? 2n : 1n);
      assert.strictEqual(original.version, established ? 2n : 1n);
      const rows = yield* db.all(app.synza_stripe_plan);
      assert.sameDeepMembers(
        rows.map((row) => [row.planVersionId, row.stripeProductId, row.stripePriceId]),
        established
          ? [
              [versions[0].id, "prod_seed", "seed"],
              [winner.id, "prod_seed", "winner"],
            ]
          : changed
            ? [
                [winner.id, "prod_winner", "winner"],
                [original.id, "prod_late", "late"],
              ]
            : [[winner.id, "prod_winner", "winner"]],
      );
      const activity = yield* db.all(app.synza_activity_log);
      assert.isEmpty(activity);
    }),
);

const recurring = plan({
  id: "pro",
  prices: [
    { amount: 1, interval: "month" },
    { amount: 10, interval: "year" },
  ],
});

// @lat: [[catalogPublication#Continuation and concurrency]]
it.effect("stops on monthly failure without replacing the winning mapping", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const gate = yield* Deferred.make<() => void>();
    const requests: string[] = [];
    const late = stripeClient(async (_, path, body) => {
      if (path === "/v1/products") return Response.json({ id: "late" });
      const interval = body.get("recurring[interval]")!;
      requests.push(interval);
      if (interval === "month")
        await new Promise<void>((resume) => {
          Deferred.doneUnsafe(gate, Effect.succeed(resume));
        });
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    const pending = yield* Effect.forkChild(push(db, late, recurring));
    const resume = yield* Deferred.await(gate);
    const winner = stripeClient((_, path, body) => {
      if (path === "/v1/products") return Response.json({ id: "winner" });
      if (body.get("recurring[interval]") === "month") return Response.json({ id: "monthly" });
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    const other = yield* Effect.flip(push(db, winner, recurring));
    resume();
    const result = yield* Effect.flip(Fiber.join(pending));
    assert.strictEqual(Redacted.value(other.cause)._tag, "ResourceInvalid");
    assert.strictEqual(Redacted.value(result.cause)._tag, "ResourceInvalid");
    assert.deepStrictEqual(other.choice, { interval: "year", intervalCount: 1 });
    assert.deepStrictEqual(result.choice, { interval: "month", intervalCount: 1 });
    assert.deepStrictEqual(requests, ["month"]);
    const rows = yield* db.all(app.synza_stripe_plan);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { stripeProductId: "winner", stripePriceId: "monthly" });
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("rejects conflicting choices on retry after annual failure", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const gate = yield* Deferred.make<() => void>();
    const client = stripeClient(async (_, path, body) => {
      if (path === "/v1/products") return Response.json({ id: "prod" });
      if (body.get("recurring[interval]") === "month") return Response.json({ id: "monthly" });
      await new Promise<void>((resolve) => {
        Deferred.doneUnsafe(gate, Effect.succeed(resolve));
      });
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    const pending = yield* Effect.forkChild(push(db, client, recurring));
    const resume = yield* Deferred.await(gate);
    const [monthly] = yield* db.all(app.synza_stripe_plan);
    assert.strictEqual(monthly.stripePriceId, "monthly");
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_plan, {
        planVersionId: monthly.planVersionId,
        stripeProductId: "prod",
        stripePriceId: "unexpected",
        billingInterval: "once",
        billingIntervalCount: null,
      }),
    );
    resume();
    assert.strictEqual(
      Redacted.value((yield* Effect.flip(Fiber.join(pending))).cause)._tag,
      "ResourceInvalid",
    );
    assert.strictEqual(
      Redacted.value((yield* Effect.flip(push(db, client, recurring))).cause)._tag,
      "MappingConflict",
    );
  }),
);

// @lat: [[publishCatalog#Acceptance scenarios]]
it.effect("a refused Product stops before publishing an independent Free Plan", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const requests: string[] = [];
    const client = stripeClient((_, path) => {
      requests.push(path);
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    const catalog = prepareCatalog([recurring, plan({ id: "free" })], "usd");
    const result = yield* Effect.flip(
      syncCatalog({
        db,
        tables: app,
        storage: { type: "memory", appId: "test" },
        destination: "test",
        provider: { catalog: catalogProvider({ db, tables: app, stripe: client }) },
        catalog,
      }),
    );
    assert.strictEqual(Redacted.value(result.cause)._tag, "ResourceInvalid");
    assert.strictEqual(result.planId, recurring.id);
    assert.isUndefined(result.choice);
    assert.deepStrictEqual(requests, ["/v1/products"]);
    assert.isEmpty(yield* db.all(app.synza_stripe_plan));
    assert.isEmpty(yield* db.all(app.synza_plan_version.where({ planId: "free" })));
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("keeps confirmed monthly readiness when annual creation and verification fail", () =>
  Effect.gen(function* () {
    const db = yield* database;
    let offline = false;
    const store: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        offline
          ? Effect.fail(new JazzError({ operation: "all", cause: "offline" }))
          : db.serializableTransaction(body),
    };
    const client = stripeClient((_, path, body) => {
      if (path === "/v1/products") return Response.json({ id: "prod" });
      if (body.get("recurring[interval]") === "month") return Response.json({ id: "monthly" });
      offline = true;
      return Response.json(
        { error: { type: "invalid_request_error", message: "refused" } },
        { status: 400 },
      );
    });
    assert.strictEqual(
      Redacted.value((yield* Effect.flip(push(store, client, recurring))).cause)._tag,
      "ResourceInvalid",
    );
    const [version] = yield* db.all(app.synza_plan_version);
    const retainedMappings = yield* db.all(app.synza_stripe_plan);
    assert.lengthOf(retainedMappings, 1);
    assert.deepInclude(retainedMappings[0], {
      planVersionId: version.id,
      billingInterval: "month",
      billingIntervalCount: 1,
      stripePriceId: "monthly",
    });
    const catalog = prepareCatalog([recurring], "usd");
    const provider = { catalog: catalogProvider({ db, tables: app, stripe: client }) };
    const offer = yield* resolveOffer(
      db,
      { tables: app, provider },
      { planId: recurring.id, interval: "month" },
      catalog.entries[0],
    );
    assert(offer.kind === "recurring");
    assert.strictEqual(offer.version.id, version.id);
    assert.strictEqual(offer.priceId, "monthly");
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect.each([plan({ id: "free" }), recurring])(
  "keeps $id ready when a name change fails after approval",
  (declaration) =>
    Effect.gen(function* () {
      const db = yield* database;
      const requests: string[] = [];
      const client = stripeClient((_, path, body) => {
        requests.push(path);
        return Response.json({
          id: path === "/v1/products" ? "prod" : body.get("recurring[interval]"),
        });
      });
      yield* push(db, client, declaration);
      const versions = yield* db.all(app.synza_plan_version);
      const mappings = yield* db.all(app.synza_stripe_plan);
      requests.length = 0;
      const blocked: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: () => Effect.fail(new JazzError({ operation: "update", cause: "rejected" })),
            }),
          ),
      };
      const failure = yield* Effect.flip(
        push(blocked, client, { ...declaration, name: "Renamed" }),
      );
      assert.deepInclude(Redacted.value(failure.cause), { operation: "update", cause: "rejected" });
      assert.deepStrictEqual(yield* db.all(app.synza_plan_version), versions);
      assert.isEmpty(requests);
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_plan), mappings);
    }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("preserves confirmed choices if storage fails after approval", () =>
  Effect.gen(function* () {
    const db = yield* database;
    let requests = 0;
    const client = stripeClient((_, path, body) => {
      requests++;
      if (path === "/v1/products") return Response.json({ id: "prod" });
      if (body.get("recurring[interval]") === "month") return Response.json({ id: "monthly" });
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    assert.strictEqual(
      Redacted.value((yield* Effect.flip(push(db, client, recurring))).cause)._tag,
      "ResourceInvalid",
    );
    const before = yield* db.all(app.synza_stripe_plan);
    let offline = false;
    const store: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        offline
          ? Effect.fail(new JazzError({ operation: "all", cause: "offline" }))
          : db.serializableTransaction(body),
    };
    const initialRequests = requests;
    offline = true;
    const retry = yield* Effect.flip(push(store, client, recurring));
    assert.strictEqual(requests, initialRequests);
    assert.deepInclude(Redacted.value(retry.cause), { operation: "all", cause: "offline" });
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_plan), before);
  }),
);

// @lat: [[catalogPublication#Continuation and concurrency]]
it.effect("allows independent Products on concurrent versions", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const gate = yield* Deferred.make<() => void>();
    const requests: string[] = [];
    const late = stripeClient(async (_, path, body) => {
      if (path === "/v1/products") return Response.json({ id: "late_product" });
      const interval = body.get("recurring[interval]")!;
      requests.push(interval);
      if (interval === "month")
        await new Promise<void>((resume) => {
          Deferred.doneUnsafe(gate, Effect.succeed(resume));
        });
      return Response.json({ id: `late_${interval}` });
    });
    const pending = yield* Effect.forkChild(push(db, late, recurring));
    const resume = yield* Deferred.await(gate);
    const winner = stripeClient((_, path) =>
      Response.json({ id: path === "/v1/products" ? "winner" : "other_price" }),
    );
    yield* push(db, winner, plan({ id: "pro", prices: [{ amount: 2 }] }));
    resume();
    yield* Fiber.join(pending);
    assert.deepStrictEqual(requests, ["month", "year"]);
    const mappings = yield* db.all(app.synza_stripe_plan);
    const versions = yield* db.all(
      app.synza_plan_version.where({ planId: "pro" }).orderBy("version"),
    );
    assert.deepStrictEqual(
      versions.map((v) => v.version),
      [1n, 2n],
    );
    assert.sameDeepMembers(
      mappings.map((m) => [
        m.planVersionId,
        m.stripeProductId,
        m.stripePriceId,
        m.billingInterval,
        m.billingIntervalCount,
      ]),
      [
        [versions[0].id, "late_product", "late_month", "month", 1],
        [versions[0].id, "late_product", "late_year", "year", 1],
        [versions[1].id, "winner", "other_price", "once", null],
      ],
    );
  }),
);

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("a failed mapping insert preserves retained terms for retry", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const blocked: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          body({
            ...tx,
            insert: (table, data, options) => {
              if (table._table === app.synza_stripe_plan._table)
                return Effect.fail(
                  new JazzError({ operation: "insert", cause: "mapping unavailable" }),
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
    const failure = yield* Effect.flip(push(blocked, client));
    assert.deepInclude(Redacted.value(failure.cause), {
      operation: "insert",
      cause: "mapping unavailable",
    });
    assert.deepInclude(failure, { planId: pack.id, choice: { interval: "once" } });
    const retained = yield* db.all(app.synza_plan_version);
    const mappings = yield* db.all(app.synza_stripe_plan);
    const activity = yield* db.all(app.synza_activity_log);
    assert.lengthOf(retained, 1);
    assert.isEmpty(mappings);
    assert.isEmpty(activity);
    const retry = yield* push(db, client);
    assert.deepStrictEqual(products, ["prod_1", "prod_2"]);
    assert.isEmpty(retry.warnings);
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
    assert.isEmpty(events);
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
      const error = yield* Effect.flip(push(lost, client));
      assert.strictEqual(error.planId, pack.id);
      assert.deepStrictEqual(
        error.choice,
        stage === "retention" ? undefined : { interval: "once" },
      );
      const version = Redacted.value(error.cause);
      // @lat: [[boundaries#Failures and diagnostics]]
      assert(version._tag === "AcceptanceUnknown" && Redacted.isRedacted(version.cause));
      assert.strictEqual(Redacted.value(version.cause), failure);
      assert.notInclude(
        JSON.stringify(version, (_, value) => (typeof value === "bigint" ? String(value) : value)),
        "private verdict detail",
      );
      const retained = yield* db.all(app.synza_plan_version);
      assert.lengthOf(retained, 1);
      const accepted = yield* db.all(app.synza_stripe_plan);
      const activity = yield* db.all(app.synza_activity_log);
      if (stage === "retention") {
        assert.strictEqual(productCreates, 0);
        assert.isEmpty(priceProducts);
        assert.isEmpty(accepted);
        assert.isEmpty(activity);
      } else {
        assert.lengthOf(accepted, 1);
        assert.isEmpty(activity);
        assert.deepInclude(accepted[0], {
          planVersionId: retained[0].id,
          stripePriceId: "accepted",
          stripeProductId: "prod_1",
        });
      }
      yield* push(db, client);
      assert.deepStrictEqual(yield* db.all(app.synza_plan_version), retained);
      assert.strictEqual(productCreates, 1);
      assert.deepStrictEqual(priceProducts, ["prod_1"]);
      if (stage === "mapping") {
        const currentMappings = yield* db.all(app.synza_stripe_plan);
        assert.deepStrictEqual(currentMappings, accepted);
        const currentActivity = yield* db.all(app.synza_activity_log);
        assert.deepStrictEqual(currentActivity, activity);
      }
    }),
);
