import { assert, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";

import { plan } from "synza";
import { createSynza } from "synza/effect";
import type { Catalog } from "synza/provider";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import {
  findEntry,
  matchesRequestedCycle,
  resolveCycle,
  resolveOffer,
} from "../../../synza/src/catalog/offers.ts";
import { previewCatalog, syncCatalog } from "../../../synza/src/catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { free } from "../../../synza/test/customer/free.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const go = plan({
  id: "go",
  name: "Go",
  group: "base",
  prices: [
    { amount: 5, interval: "month" },
    { amount: 12, interval: "month", intervalCount: 3 },
  ],
});
const pack = plan({ id: "pack", name: "Pack", prices: [{ amount: 2 }] });
const plans = [free, go, pack];
const catalog = prepareCatalog(plans, "usd");
const packCatalog = prepareCatalog([pack], "usd");

const recurring = { product: "prod_go", currency: "usd", "recurring[interval]": "month" };
const quarterly = { ...recurring, unit_amount: "1200", "recurring[interval_count]": "3" };

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it.effect("binds each store and currency independently on a shared provider", () =>
  Effect.gen(function* () {
    const currencies: string[] = [];
    const provider = stripeProvider({
      client: stripeClient((_, path, body) => {
        if (path === "/v1/products") return Response.json({ id: `prod_${currencies.length}` });
        currencies.push(body.get("currency")!);
        return Response.json({ id: `price_${currencies.length}` });
      }),
      account: "acct_test",
      livemode: false,
      webhookSecret: "whsec_test",
    });
    const options = { plans: [pack], provider, storage: { type: "memory" } } as const;
    const usd = yield* createSynza(options);
    const eur = yield* createSynza({ ...options, currency: "eur" });
    yield* usd.ready();
    yield* eur.ready();
    for (const billing of [usd, eur]) {
      yield* billing.syncCatalog();
      const snapshot = yield* billing.previewCatalog();
      assert.strictEqual(snapshot.plans[0].version, 1n);
      yield* billing.syncCatalog();
      assert.deepStrictEqual(yield* billing.previewCatalog(), snapshot);
    }
    assert.deepStrictEqual(currencies, ["usd", "eur"]);
  }),
);

const context = Effect.gen(function* () {
  const db = yield* memoryDatabase({ app, permissions });
  const requests: Array<[string, Record<string, string>]> = [];
  const prices = new Map<string, { id?: string }>([
    ["500", { id: "monthly" }],
    ["1200", { id: "quarterly" }],
    ["200", { id: "pack" }],
  ]);
  const faults = { updateStatus: 200 };
  const client = stripeClient((method, path, body) => {
    requests.push([`${method} ${path}`, Object.fromEntries(body)]);
    if (path === "/v1/products")
      return Response.json({ id: body.get("name") === "Go" ? "prod_go" : "prod_pack" });
    const price = prices.get(body.get("unit_amount") ?? "");
    if (path === "/v1/prices" && price) return Response.json(price);
    const status = path.startsWith("/v1/products/") ? faults.updateStatus : 400;
    if (status === 200) return Response.json({});
    return Response.json(
      { error: { type: "invalid_request_error", message: "Rejected" } },
      { status },
    );
  });
  const provider = stripeProvider({
    client,
    account: "acct_test",
    livemode: false,
    webhookSecret: "whsec_test",
  });
  const connect = (catalog: Catalog) => ({
    db,
    tables: app,
    storage: { type: "memory", appId: "test" },
    destination: provider.destination,
    catalog,
    provider: provider.connect(db, app, catalog),
  });
  return { ctx: connect(catalog), connect, requests, prices, faults, provider };
});

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("reuses only the nearest lower version across a numbering gap", () =>
  Effect.gen(function* () {
    const { ctx, connect, requests } = yield* context;
    const oldest = plan({ id: pack.id, name: pack.name, prices: [{ amount: 5 }] });
    yield* syncCatalog(connect(prepareCatalog([oldest], "usd")));
    yield* syncCatalog(connect(packCatalog));
    const versions = yield* ctx.db.all(app.synza_plan_version.orderBy("version"));
    const refs = yield* ctx.db.all(app.synza_stripe_plan);
    assert.deepStrictEqual(
      versions.map((v) => [v.version, refs.find((r) => r.planVersionId === v.id)?.stripePriceId]),
      [
        [1n, "monthly"],
        [2n, "pack"],
      ],
    );
    const changed = connect(prepareCatalog([{ ...pack, group: "new" }], "usd"));
    const { planVersionId } = yield* acceptVersion(ctx.db, app, changed.catalog.entries[0], "usd");
    yield* ctx.db.serializableTransaction((tx) =>
      tx.update(app.synza_plan_version, planVersionId, { version: 4n }),
    );
    requests.length = 0;
    yield* syncCatalog(changed);
    assert.isEmpty(requests);
    const rows = yield* ctx.db.all(app.synza_stripe_plan.where({ planVersionId }));
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { stripeProductId: "prod_pack", stripePriceId: "pack" });
  }),
);

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("does not search past the preceding version for a compatible Price", () =>
  Effect.gen(function* () {
    const { ctx, connect, requests, prices } = yield* context;
    const push = (amount: number, group: string) =>
      syncCatalog(
        connect(
          prepareCatalog([plan({ id: "pack", name: "Pack", group, prices: [{ amount }] })], "usd"),
        ),
      );
    yield* push(2, "a");
    yield* push(5, "b");
    prices.set("200", { id: "fresh" });
    requests.length = 0;
    yield* push(2, "c");
    assert.deepStrictEqual(requests, [
      ["POST /v1/prices", { product: "prod_pack", currency: "usd", unit_amount: "200" }],
    ]);
    requests.length = 0;
    yield* push(2, "a");
    assert.isEmpty(requests);
    const versions = yield* ctx.db.all(app.synza_plan_version.orderBy("version"));
    const refs = yield* ctx.db.all(app.synza_stripe_plan);
    assert.deepStrictEqual(
      versions.map((v) => refs.find((r) => r.planVersionId === v.id)?.stripePriceId),
      ["pack", "monthly", "fresh"],
    );
  }),
);

// @lat: [[subscription#New subscriptions#Plan selection]]
it.effect("interprets retained cycles before reading billing references", () =>
  Effect.gen(function* () {
    const { ctx, connect } = yield* context;
    yield* syncCatalog(ctx);
    const [planVersion] = yield* ctx.db.all(app.synza_plan_version.where({ planId: go.id }));
    const source = { planVersion, billingInterval: "month", billingIntervalCount: 1 } as const;
    const unexpectedMapping = () => Effect.die("Unexpected mapping read");
    const unexpectedRead = (): never => {
      throw new Error("Unexpected Jazz read");
    };
    const noReads = { one: unexpectedRead, all: unexpectedRead };
    assert.isTrue(matchesRequestedCycle(source, { interval: "month" }));
    assert.deepInclude(yield* Effect.flip(resolveCycle(noReads, source, {}, unexpectedMapping)), {
      _tag: "CycleConflict",
    });
    const captured = { ...source, billingIntervalCount: 3 };
    const requested = { interval: "month", intervalCount: 3 } as const;
    assert.isTrue(matchesRequestedCycle(captured, requested));
    assert.isFalse(matchesRequestedCycle(captured, {}));
    assert.isFalse(matchesRequestedCycle(source, requested));
    yield* syncCatalog(connect(prepareCatalog([{ ...go, group: "other" }], "usd")));
    const [other] = yield* ctx.db.all(app.synza_plan_version.where({ planId: go.id, version: 2n }));
    assert.notStrictEqual(other.id, planVersion.id);
    const target = yield* resolveCycle(ctx.db, source, requested, ctx.provider.catalog.mappings);
    assert.deepInclude(target, {
      kind: "recurring",
      providerPriceId: "quarterly",
      version: planVersion,
    });
  }),
);

// @lat: [[stripe#Configuration and preview]]
it.effect("declines the mixed preview without local or Stripe writes", () =>
  Effect.gen(function* () {
    const { ctx, requests } = yield* context;
    const storage = {
      type: "remote",
      appId: "test",
      secret: "private",
      backendCredential: () => "private",
    };
    const preview = yield* previewCatalog({ ...ctx, storage });
    assert.deepStrictEqual(preview.storage, { type: "remote", appId: "test" });
    assert.lengthOf(preview.plans, 3);
    for (const item of preview.plans) assert.strictEqual(item.action, "create");
    assert.isEmpty(requests);
    const versions = yield* ctx.db.all(app.synza_plan_version);
    const mappings = yield* ctx.db.all(app.synza_stripe_plan);
    const activity = yield* ctx.db.all(app.synza_activity_log);
    assert.isEmpty(versions);
    assert.isEmpty(mappings);
    assert.isEmpty(activity);
  }),
);

// @lat: [[publishCatalog#Publish offers]]
it.effect("publishes both cycles and the pack, then reuses the same offers", () =>
  Effect.gen(function* () {
    const { ctx, requests } = yield* context;
    yield* syncCatalog(ctx);
    // @lat: [[stripe#Catalog publication#Interrupted push]]
    assert.sameDeepMembers(requests, [
      ["POST /v1/products", { name: "Go" }],
      ["POST /v1/products", { name: "Pack" }],
      ["POST /v1/prices", { ...recurring, unit_amount: "500", "recurring[interval_count]": "1" }],
      ["POST /v1/prices", quarterly],
      ["POST /v1/prices", { product: "prod_pack", currency: "usd", unit_amount: "200" }],
    ]);
    const versions = yield* ctx.db.all(app.synza_plan_version);
    assert.sameMembers(
      versions.map((v) => v.planId),
      plans.map((p) => p.id),
    );
    const planIds = new Map(versions.map((v) => [v.id, v.planId]));
    const mappings = yield* ctx.db.all(app.synza_stripe_plan);
    assert.sameDeepMembers(
      mappings.map((row) => [
        planIds.get(row.planVersionId),
        row.stripeProductId,
        row.stripePriceId,
        row.billingInterval,
        row.billingIntervalCount,
      ]),
      [
        ["go", "prod_go", "monthly", "month", 1],
        ["go", "prod_go", "quarterly", "month", 3],
        ["pack", "prod_pack", "pack", "once", null],
      ],
    );
    requests.length = 0;
    const preview = yield* previewCatalog(ctx);
    assert.isFalse(preview.hasChanges);
    yield* syncCatalog(ctx);
    assert.sameDeepMembers(yield* ctx.db.all(app.synza_plan_version), versions);
    assert.isEmpty(requests);
    const reusedMappings = yield* ctx.db.all(app.synza_stripe_plan);
    assert.sameDeepMembers(reusedMappings, mappings);
  }),
);

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("batched preview rejects conflicting references on the second paid Plan", () =>
  Effect.gen(function* () {
    const { ctx, requests } = yield* context;
    yield* syncCatalog(ctx);
    requests.length = 0;
    const [packMapping] = yield* ctx.db.all(app.synza_stripe_plan.where({ stripePriceId: "pack" }));
    yield* ctx.db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_plan, {
        planVersionId: packMapping.planVersionId,
        stripeProductId: packMapping.stripeProductId,
        stripePriceId: "duplicate",
        billingInterval: "once",
      }),
    );
    const error = yield* Effect.flip(previewCatalog(ctx));
    assert.deepInclude(error, {
      _tag: "PriceReferenceConflict",
      planVersionId: packMapping.planVersionId,
      field: "duplicate billing cycle",
    });
    assert.isEmpty(requests);
  }),
);

// @lat: [[stripe#Catalog publication]]
it.effect("creates a new Price when only the billing cycle count changes", () =>
  Effect.gen(function* () {
    const { ctx, connect, requests, prices } = yield* context;
    const push = (intervalCount: number) => {
      const offer = plan({
        id: go.id,
        name: go.name,
        prices: [{ amount: 5, interval: "month", intervalCount }],
      });
      return syncCatalog(connect(prepareCatalog([offer], "usd")));
    };
    yield* push(1);
    requests.length = 0;
    prices.set("500", { id: "quarterly" });
    yield* push(3);
    const [version] = yield* ctx.db.all(app.synza_plan_version.where({ version: 2n }));
    assert.deepStrictEqual(requests, [["POST /v1/prices", { ...quarterly, unit_amount: "500" }]]);
    const rows = yield* ctx.db.all(app.synza_stripe_plan.where({ planVersionId: version.id }));
    assert.deepStrictEqual(
      rows.map((row) => row.stripePriceId),
      ["quarterly"],
    );
  }),
);

// @lat: [[stripe#Catalog publication]]
it.effect("reuses compatible cycles only within the same Plan and currency", () =>
  Effect.gen(function* () {
    const { ctx, connect, requests, prices } = yield* context;
    yield* syncCatalog(connect(prepareCatalog([go], "usd")));
    requests.length = 0;
    prices.set("1400", { id: "changed" });
    const changed = plan({
      id: go.id,
      name: "Go",
      prices: [
        { amount: 5, interval: "month" },
        { amount: 14, interval: "month", intervalCount: 3 },
      ],
    });
    yield* syncCatalog(connect(prepareCatalog([changed], "usd")));
    const [version] = yield* ctx.db.all(app.synza_plan_version.where({ version: 2n }));
    assert.deepStrictEqual(requests, [["POST /v1/prices", { ...quarterly, unit_amount: "1400" }]]);
    const rows = yield* ctx.db.all(app.synza_stripe_plan.where({ planVersionId: version.id }));
    assert.sameDeepMembers(
      rows.map((r) => [r.billingInterval, r.billingIntervalCount, r.stripePriceId]),
      [
        ["month", 1, "monthly"],
        ["month", 3, "changed"],
      ],
    );
    requests.length = 0;
    prices.set("500", { id: "monthly_eur" });
    prices.set("1400", { id: "changed_eur" });
    const eur = yield* syncCatalog(connect(prepareCatalog([changed], "eur")));
    assert.isEmpty(eur.warnings);
    assert.deepStrictEqual(
      requests.map(([path, body]) => [path, body.currency]),
      [
        ["POST /v1/prices", "eur"],
        ["POST /v1/prices", "eur"],
      ],
    );
    requests.length = 0;
    prices.set("500", { id: "other_monthly" });
    prices.set("1400", { id: "other_quarterly" });
    const other = yield* syncCatalog(
      connect(prepareCatalog([{ ...changed, id: "other", name: "Other" }], "usd")),
    );
    assert.isEmpty(other.warnings);
    assert.deepStrictEqual(
      requests.map(([path]) => path),
      ["POST /v1/products", "POST /v1/prices", "POST /v1/prices"],
    );
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("stops when the first choice fails", () =>
  Effect.gen(function* () {
    const { ctx, connect, prices, requests } = yield* context;
    prices.delete("500");
    const failure = yield* Effect.flip(syncCatalog(connect(prepareCatalog([go], "usd"))));
    assert.strictEqual(Redacted.value(failure.cause)._tag, "ResourceInvalid");
    assert.deepStrictEqual(failure.choice, { interval: "month", intervalCount: 1 });
    assert.lengthOf(requests, 2);
    assert.isEmpty(yield* ctx.db.all(app.synza_stripe_plan));
  }),
);

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("keeps an uncertain Price private without losing its public classification", () =>
  Effect.gen(function* () {
    const { provider, prices } = yield* context;
    prices.set("200", {});
    const billing = yield* createSynza({ plans: [pack], provider, storage: { type: "memory" } });
    const failure = yield* Effect.flip(billing.syncCatalog());
    assert.strictEqual(failure.code, "OUTCOME_UNKNOWN");
    assert.notInclude(JSON.stringify(failure), pack.id);
    assert(Redacted.isRedacted(failure.cause));
    assert.deepInclude(Redacted.value(failure.cause), {
      _tag: "CatalogSyncFailed",
      planId: pack.id,
      choice: { interval: "once" },
    });
  }),
);

// @lat: [[stripe#Display metadata]]
// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("keeps earlier and current display warnings on a failed choice", () =>
  Effect.gen(function* () {
    const { ctx, connect, faults } = yield* context;
    yield* syncCatalog(ctx);
    faults.updateStatus = 400;
    const changed = plan({
      id: go.id,
      name: "Renamed",
      group: "base",
      prices: [
        { interval: "month", amount: 5 },
        { interval: "month", intervalCount: 3, amount: 13 },
      ],
    });
    const error = yield* Effect.flip(
      syncCatalog(connect(prepareCatalog([{ ...pack, name: "Credits" }, changed], "usd"))),
    );
    assert.deepInclude(error, {
      planId: go.id,
      choice: { interval: "month", intervalCount: 3 },
      warnings: [
        { planId: pack.id, display: "failed" },
        { planId: go.id, display: "failed" },
      ],
    });
    assert.strictEqual(Redacted.value(error.cause)._tag, "ResourceInvalid");
  }),
);

// @lat: [[stripe#Display metadata]]
it.effect("a rename only updates the mapped Product and cannot revoke readiness", () =>
  Effect.gen(function* () {
    const { connect, requests, faults } = yield* context;
    const ctx = connect(packCatalog);
    yield* syncCatalog(ctx);
    const [mapping] = yield* ctx.db.all(app.synza_stripe_plan);
    for (const [status, display] of [
      [400, "failed"],
      [404, "failed"],
      [500, "uncertain"],
      [200, "synced"],
    ] as const) {
      faults.updateStatus = status;
      requests.length = 0;
      const renamed = yield* syncCatalog(
        connect(prepareCatalog([{ ...pack, name: `Credits ${status}` }], "usd")),
      );
      assert.deepStrictEqual(
        renamed.warnings,
        status === 200 ? [] : [{ planId: pack.id, display }],
      );
      assert.notInclude(JSON.stringify(renamed), "Rejected");
      assert.deepStrictEqual(requests, [
        [`POST /v1/products/${mapping.stripeProductId}`, { name: `Credits ${status}` }],
      ]);
    }
    requests.length = 0;
    yield* syncCatalog(connect(prepareCatalog([{ ...pack, name: "Credits 200" }], "usd")));
    assert.isEmpty(requests);
    yield* syncCatalog(ctx);
    assert.deepStrictEqual(requests, [
      [`POST /v1/products/${mapping.stripeProductId}`, { name: "Pack" }],
    ]);
    const mappings = yield* ctx.db.all(app.synza_stripe_plan);
    assert.deepStrictEqual(mappings, [mapping]);
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("a missing Price ID cannot establish readiness", () =>
  Effect.gen(function* () {
    const { connect, prices } = yield* context;
    const ctx = connect(packCatalog);
    prices.set("200", {});
    const incomplete = yield* Effect.flip(syncCatalog(ctx));
    assert.strictEqual(Redacted.value(incomplete.cause)._tag, "PublicationUnknown");
    assert.deepInclude(incomplete, { planId: "pack", choice: { interval: "once" } });
    const mappings = yield* ctx.db.all(app.synza_stripe_plan);
    const activity = yield* ctx.db.all(app.synza_activity_log);
    assert.isEmpty(mappings);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalogPublication#Continuation and concurrency]]
it.effect("keeps ready cycles selectable and retries only missing choices", () =>
  Effect.gen(function* () {
    const { ctx, prices, requests } = yield* context;
    prices.delete("1200");
    const error = yield* Effect.flip(syncCatalog(ctx));
    assert.deepInclude(error, { planId: "go", choice: { interval: "month", intervalCount: 3 } });
    const failed = Redacted.value(error.cause);
    assert(failed._tag === "ResourceInvalid");
    assert("cause" in failed && Redacted.isRedacted(failed.cause));
    assert.deepInclude(Redacted.value(failed.cause), { statusCode: 400 });
    assert.notInclude(JSON.stringify(failed.cause), "Rejected");
    const monthly = yield* resolveOffer(
      ctx.db,
      ctx.tables,
      { planId: go.id, interval: "month" },
      findEntry(ctx.catalog, go.id),
      ctx.provider.catalog.mappings,
    );
    assert(monthly.kind === "recurring");
    assert.strictEqual(monthly.providerPriceId, "monthly");
    const preview = yield* previewCatalog(ctx);
    assert.deepStrictEqual(
      preview.plans.map((p) => p.action),
      ["unchanged", "sync", "create"],
    );
    assert.deepStrictEqual(preview.plans[1].missing, [go.prices![1]]);
    assert.lengthOf(yield* ctx.db.all(app.synza_plan_version), 2);
    const accepted = yield* ctx.db.all(app.synza_stripe_plan);
    assert.lengthOf(accepted, 1);
    assert.deepInclude(accepted[0], {
      planVersionId: monthly.version.id,
      stripePriceId: "monthly",
      billingIntervalCount: 1,
    });
    prices.set("1200", { id: "quarterly" });
    requests.length = 0;
    yield* syncCatalog(ctx);
    assert.deepStrictEqual(requests, [
      ["POST /v1/prices", quarterly],
      ["POST /v1/products", { name: "Pack" }],
      ["POST /v1/prices", { product: "prod_pack", currency: "usd", unit_amount: "200" }],
    ]);
    assert.isFalse((yield* previewCatalog(ctx)).hasChanges);
    const mappings = yield* ctx.db.all(app.synza_stripe_plan);
    assert.lengthOf(mappings, 3);
    assert.deepInclude(mappings, accepted[0]);
    assert.isEmpty(yield* ctx.db.all(app.synza_activity_log));
  }),
);
