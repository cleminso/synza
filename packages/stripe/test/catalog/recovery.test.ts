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

import { selectBillingCycle, selectSubscriptionOffer } from "../../../synza/src/catalog/offers.ts";
import { publishCatalog } from "../../../synza/src/catalog/publication.ts";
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
function push(db: JazzDb, client: Stripe, declaration: Plan = pack, approve = () => true) {
  const catalog = prepareCatalog([declaration], "usd");
  return publishCatalog(
    {
      db,
      tables: app,
      storage: { type: "memory", appId: "test" },
      destination: "test",
      provider: { catalog: catalogProvider({ db, tables: app, stripe: client, catalog }) },
      catalog,
    },
    { approve },
  );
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
        assert.strictEqual(seed.status, "complete");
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
it.effect("stops when recovery finds another Product after monthly creation fails", () =>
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
    const other = yield* push(db, winner, recurring);
    resume();
    const result = yield* Fiber.join(pending);
    assert.strictEqual(other.status, "partial");
    assert.deepStrictEqual(requests, ["month"]);
    assert.strictEqual(result.status, "partial");
    assert.deepStrictEqual(
      result.versions[0].choices.map((c) => [c.interval, c.ready, c.failure]),
      [
        ["month", true, "failed"],
        ["year", false, "failed"],
      ],
    );
    const rows = yield* db.all(app.synza_stripe_plan);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { stripeProductId: "winner", stripePriceId: "monthly" });
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect(
  "invalidates monthly readiness if a conflicting cycle appears during annual creation",
  () =>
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
      const result = yield* Fiber.join(pending);
      assert.strictEqual(result.status, "partial");
      assert.strictEqual(result.versions[0].ready, "unknown");
      assert.deepStrictEqual(
        result.versions[0].choices.map((c) => [c.interval, c.ready, c.failure]),
        [
          ["month", "unknown", undefined],
          ["year", "unknown", "failed"],
        ],
      );
    }),
);

// @lat: [[publishCatalog#Acceptance scenarios]]
it.effect("a refused Product does not prevent publication of an independent Free Plan", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const requests: string[] = [];
    const client = stripeClient((_, path) => {
      requests.push(path);
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    const catalog = prepareCatalog([recurring, plan({ id: "free" })], "usd");
    const result = yield* publishCatalog(
      {
        db,
        tables: app,
        storage: { type: "memory", appId: "test" },
        destination: "test",
        provider: { catalog: catalogProvider({ db, tables: app, stripe: client, catalog }) },
        catalog,
      },
      { approve: () => true },
    );
    assert.strictEqual(result.status, "partial");
    assert.deepStrictEqual(requests, ["/v1/products"]);
    assert.deepStrictEqual(
      result.versions[0].choices.map((c) => [c.interval, c.failure]),
      [
        ["month", "failed"],
        ["year", "failed"],
      ],
    );
    assert.deepInclude(result.versions[1], { planId: "free", ready: true, status: "ready" });
    assert.isEmpty(yield* db.all(app.synza_stripe_plan));
    assert.lengthOf(yield* db.all(app.synza_plan_version.where({ planId: "free" })), 1);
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
    const result = yield* push(store, client, recurring);
    assert.strictEqual(result.status, "partial");
    assert.deepStrictEqual(
      result.versions[0].choices.map((c) => [c.interval, c.ready, c.failure]),
      [
        ["month", true, undefined],
        ["year", "unknown", "failed"],
      ],
    );
    const version = result.versions[0];
    assert("planVersionId" in version);
    const retainedMappings = yield* db.all(app.synza_stripe_plan);
    assert.lengthOf(retainedMappings, 1);
    assert.deepInclude(retainedMappings[0], {
      planVersionId: version.planVersionId,
      billingInterval: "month",
      billingIntervalCount: 1,
      stripePriceId: "monthly",
    });
    const catalog = prepareCatalog([recurring], "usd");
    const provider = { catalog: catalogProvider({ db, tables: app, stripe: client, catalog }) };
    const monthly = yield* Effect.fromResult(
      selectBillingCycle(catalog.entries[0], { interval: "month" }),
    );
    assert(monthly);
    const offer = yield* db.serializableTransaction((tx) =>
      selectSubscriptionOffer(tx, { tables: app, provider }, monthly),
    );
    assert.strictEqual(offer.version.id, version.planVersionId);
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
      const first = yield* push(db, client, declaration);
      assert(first.status === "complete");
      const [version] = first.versions;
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
      const result = yield* push(blocked, client, { ...declaration, name: "Renamed" });
      assert.strictEqual(result.status, "partial");
      assert.deepInclude(result.versions[0], {
        status: "failed",
        ready: true,
        version: version.version,
        planVersionId: version.planVersionId,
      });
      assert.deepStrictEqual(result.versions[0].choices, version.choices);
      const failed = result.versions[0];
      assert("cause" in failed && Redacted.isRedacted(failed.cause));
      assert.deepInclude(Redacted.value(failed.cause), { operation: "update", cause: "rejected" });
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
    const first = yield* push(db, client, recurring);
    assert.strictEqual(first.status, "partial");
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
    const retry = yield* push(store, client, recurring, () => {
      offline = true;
      return true;
    });
    assert.strictEqual(requests, initialRequests);
    assert.strictEqual(retry.status, "partial");
    assert.deepStrictEqual(
      retry.versions[0].choices.map((c) => c.ready),
      [true, "unknown"],
    );
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_plan), before);
  }),
);

// @lat: [[catalogPublication#Continuation and concurrency]]
it.effect("stops after losing the Product and accounts for the skipped annual choice", () =>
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
    const other = yield* push(db, winner, plan({ id: "pro", prices: [{ amount: 2 }] }));
    resume();
    const result = yield* Fiber.join(pending);
    assert.strictEqual(other.status, "complete");
    assert.deepStrictEqual(requests, ["month"]);
    assert.strictEqual(result.status, "partial");
    assert.deepStrictEqual(
      result.versions[0].choices.map((c) => [c.interval, c.ready, c.failure]),
      [
        ["month", false, "failed"],
        ["year", false, "failed"],
      ],
    );
    const retainedMappings = yield* db.all(app.synza_stripe_plan);
    assert.deepStrictEqual(
      retainedMappings.map((row) => row.stripePriceId),
      ["other_price"],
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
    const result = yield* push(blocked, client);
    assert.strictEqual(result.status, "partial");
    assert.deepInclude(result.versions[0], { status: "failed", ready: false, version: 1n });
    const failed = result.versions[0];
    assert("cause" in failed && Redacted.isRedacted(failed.cause));
    assert.deepInclude(Redacted.value(failed.cause), {
      operation: "insert",
      cause: "mapping unavailable",
    });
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
        assert.isEmpty(activity);
        assert.deepInclude(accepted[0], {
          planVersionId: version.planVersionId,
          stripePriceId: "accepted",
          stripeProductId: "prod_1",
        });
      }
      const retried = yield* push(db, client);
      assert.strictEqual(retried.status, "complete");
      assert.deepInclude(retried.versions[0], { planVersionId: version.planVersionId });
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
