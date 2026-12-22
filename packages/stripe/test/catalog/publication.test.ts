import { assert, it } from "@effect/vitest";
import { Effect, Option, Redacted } from "effect";

import { stripe } from "@synza/stripe";
import { plan } from "synza/catalog";
import { createSynza } from "synza/effect";
import type { Catalog } from "synza/provider";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import {
  selectBillingCycle,
  selectFreeOffer,
  selectPurchaseOffer,
  selectSubscriptionOffer,
} from "../../../synza/src/catalog/offers.ts";
import { publishCatalog } from "../../../synza/src/catalog/publication.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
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
const approve = () => true;
const recurring = { product: "prod_go", currency: "usd", "recurring[interval]": "month" };
const quarterly = { ...recurring, unit_amount: "1200", "recurring[interval_count]": "3" };

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it.effect("binds each store and currency independently on a shared provider", () =>
  Effect.gen(function* () {
    const currencies: string[] = [];
    const provider = stripe({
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
      const result = yield* billing.publishCatalog({ approve });
      assert(result.status === "complete");
      assert.strictEqual(result.versions[0].version, 1n);
      const retry = yield* billing.publishCatalog({ approve });
      assert(retry.status === "complete");
      assert.strictEqual(retry.versions[0].planVersionId, result.versions[0].planVersionId);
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
  const provider = stripe({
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
  return { ctx: connect(catalog), connect, requests, prices, faults };
});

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
    const result = yield* publishCatalog(
      { ...ctx, storage },
      {
        approve: (preview) => {
          assert.deepStrictEqual(preview.storage, { type: "remote", appId: "test" });
          assert.lengthOf(preview.plans, 3);
          for (const item of preview.plans)
            assert.deepInclude(item, { change: "create", ready: false, retainedVersion: null });
          return false;
        },
      },
    );
    assert.strictEqual(result.status, "declined");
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
    const result = yield* publishCatalog(ctx, { approve });
    assert(result.status === "complete");
    // @lat: [[stripe#Catalog publication#Interrupted push]]
    assert.sameDeepMembers(requests, [
      ["POST /v1/products", { name: "Go" }],
      ["POST /v1/products", { name: "Pack" }],
      ["POST /v1/prices", { ...recurring, unit_amount: "500", "recurring[interval_count]": "1" }],
      ["POST /v1/prices", quarterly],
      ["POST /v1/prices", { product: "prod_pack", currency: "usd", unit_amount: "200" }],
    ]);
    assert.sameMembers(
      result.versions.map((v) => v.planId),
      plans.map((plan) => plan.id),
    );
    for (const version of result.versions)
      assert.deepInclude(version, { status: "ready", ready: true });
    const planIds = new Map(result.versions.map((v) => [v.planVersionId, v.planId]));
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
    const reused = yield* publishCatalog(ctx, {
      approve: (preview) => {
        for (const item of preview.plans)
          assert.deepInclude(item, { change: "reuse", ready: true });
        return true;
      },
    });
    assert(reused.status === "complete");
    assert(result.status === "complete");
    assert.sameDeepMembers(
      reused.versions.map((v) => v.planVersionId),
      result.versions.map((v) => v.planVersionId),
    );
    assert.isEmpty(requests);
    const reusedMappings = yield* ctx.db.all(app.synza_stripe_plan);
    assert.sameDeepMembers(reusedMappings, mappings);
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
      return publishCatalog(connect(prepareCatalog([offer], "usd")), { approve });
    };
    const firstPush = yield* push(1);
    assert.strictEqual(firstPush.status, "complete");
    requests.length = 0;
    prices.set("500", { id: "quarterly" });
    const result = yield* push(3);
    assert(result.status === "complete");
    assert.deepStrictEqual(requests, [["POST /v1/prices", { ...quarterly, unit_amount: "500" }]]);
    const rows = yield* ctx.db.all(
      app.synza_stripe_plan.where({ planVersionId: result.versions[0].planVersionId }),
    );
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
    yield* publishCatalog(connect(prepareCatalog([go], "usd")), { approve });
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
    const result = yield* publishCatalog(connect(prepareCatalog([changed], "usd")), { approve });
    assert(result.status === "complete");
    assert.deepStrictEqual(requests, [["POST /v1/prices", { ...quarterly, unit_amount: "1400" }]]);
    const rows = yield* ctx.db.all(
      app.synza_stripe_plan.where({ planVersionId: result.versions[0].planVersionId }),
    );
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
    const eur = yield* publishCatalog(connect(prepareCatalog([changed], "eur")), { approve });
    assert.strictEqual(eur.status, "complete");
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
    const other = yield* publishCatalog(
      connect(prepareCatalog([{ ...changed, id: "other", name: "Other" }], "usd")),
      { approve },
    );
    assert.strictEqual(other.status, "complete");
    assert.deepStrictEqual(
      requests.map(([path]) => path),
      ["POST /v1/products", "POST /v1/prices", "POST /v1/prices"],
    );
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("publishes a later choice even when the first fails", () =>
  Effect.gen(function* () {
    const { ctx, connect, prices } = yield* context;
    prices.delete("500");
    const result = yield* publishCatalog(connect(prepareCatalog([go], "usd")), { approve });
    assert(result.status === "partial");
    assert.deepStrictEqual(
      result.versions[0].choices.map((c) => [c.intervalCount, c.ready]),
      [
        [1, false],
        [3, true],
      ],
    );
    const rows = yield* ctx.db.all(app.synza_stripe_plan);
    assert.deepStrictEqual(
      rows.map((r) => r.stripePriceId),
      ["quarterly"],
    );
  }),
);

// @lat: [[stripe#Display metadata]]
it.effect("a rename only updates the mapped Product and cannot revoke readiness", () =>
  Effect.gen(function* () {
    const { connect, requests, faults } = yield* context;
    const ctx = connect(packCatalog);
    yield* publishCatalog(ctx, { approve });
    const [mapping] = yield* ctx.db.all(app.synza_stripe_plan);
    for (const [status, display] of [
      [400, "failed"],
      [404, "failed"],
      [500, "uncertain"],
      [200, "synced"],
    ] as const) {
      faults.updateStatus = status;
      requests.length = 0;
      const renamed = yield* publishCatalog(
        connect(prepareCatalog([{ ...pack, name: `Credits ${status}` }], "usd")),
        { approve },
      );
      assert.strictEqual(renamed.status, "complete");
      // @lat: [[boundaries#Failures and diagnostics]]
      if (status !== 200) {
        const version = renamed.versions[0];
        assert("displayCause" in version);
        const cause = version.displayCause;
        assert(Redacted.isRedacted(cause));
        assert.deepInclude(Redacted.value(cause), { statusCode: status });
        assert.notInclude(JSON.stringify(cause), "Rejected");
      }
      assert.deepInclude(renamed.versions[0], {
        planVersionId: mapping.planVersionId,
        ready: true,
        display,
      });
      assert.deepStrictEqual(requests, [
        [`POST /v1/products/${mapping.stripeProductId}`, { name: `Credits ${status}` }],
      ]);
    }
    requests.length = 0;
    yield* publishCatalog(connect(prepareCatalog([{ ...pack, name: "Credits 200" }], "usd")), {
      approve,
    });
    assert.isEmpty(requests);
    yield* publishCatalog(ctx, { approve });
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
    const incomplete = yield* publishCatalog(ctx, { approve });
    assert.deepInclude(incomplete.versions[0], { status: "uncertain", ready: false });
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
    const partial = yield* publishCatalog(ctx, { approve });
    assert.strictEqual(partial.status, "partial");
    // @lat: [[boundaries#Failures and diagnostics]]
    const failed = partial.versions.find((v) => v.planId === go.id);
    assert(failed && "cause" in failed && Redacted.isRedacted(failed.cause));
    assert.deepInclude(Redacted.value(failed.cause), { statusCode: 400 });
    assert.notInclude(JSON.stringify(failed.cause), "Rejected");
    assert.deepInclude(
      partial.versions.find((v) => v.planId === go.id),
      { status: "failed", ready: false },
    );
    const [freeEntry, goEntry] = catalog.entries;
    const monthlyOffer = ctx.db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const monthly = yield* Effect.fromResult(
          selectBillingCycle(goEntry, { interval: "month" }),
        );
        assert(monthly);
        const offer = yield* selectSubscriptionOffer(tx, ctx, monthly);
        assert.strictEqual(offer.priceId, "monthly");
        return offer.version.id;
      }),
    );
    const partialId = yield* monthlyOffer;
    assert.deepStrictEqual(
      failed.choices.map((c) => [c.interval, c.intervalCount, c.ready]),
      [
        ["month", 1, true],
        ["month", 3, false],
      ],
    );
    const defaultOffer = yield* selectFreeOffer(ctx.db, app, freeEntry);
    const packOffer = yield* selectPurchaseOffer(ctx.db, ctx, pack.id);
    assert(Option.isSome(defaultOffer) && Option.isSome(packOffer));
    const independent = [defaultOffer.value.planVersion.id, packOffer.value.planVersionId];
    const partialActivity = yield* ctx.db.all(app.synza_activity_log);
    assert.isEmpty(partialActivity);
    const retained = yield* ctx.db.all(app.synza_plan_version);
    assert.lengthOf(retained, 3);
    const accepted = yield* ctx.db.all(app.synza_stripe_plan);
    assert.lengthOf(accepted, 2);
    const monthly = accepted.find((row) => row.billingInterval === "month");
    assert.deepInclude(monthly, { stripePriceId: "monthly", billingIntervalCount: 1 });
    prices.set("1200", { id: "quarterly" });
    requests.length = 0;
    const recovered = yield* publishCatalog(ctx, {
      approve: (preview) => {
        assert.deepInclude(preview.plans[1], {
          change: "reuse",
          ready: false,
          retainedVersion: 1n,
        });
        assert.deepStrictEqual(
          preview.plans[1].choices.map((c) => [c.intervalCount, c.ready]),
          [
            [1, true],
            [3, false],
          ],
        );
        return true;
      },
    });
    assert.strictEqual(recovered.status, "complete");
    assert.deepStrictEqual(
      requests.filter(([path]) => path.includes("/v1/prices")),
      [["POST /v1/prices", quarterly]],
    );
    const versions = yield* ctx.db.all(app.synza_plan_version);
    assert.sameDeepMembers(versions, retained);
    const mappings = yield* ctx.db.all(app.synza_stripe_plan);
    for (const row of accepted) assert.deepInclude(mappings, row);
    const goId = yield* monthlyOffer;
    assert.strictEqual(goId, partialId);
    assert.sameMembers(
      versions.map((v) => v.id),
      [...independent, goId],
    );
    const recoveredActivity = yield* ctx.db.all(app.synza_activity_log);
    assert.isEmpty(recoveredActivity);
  }),
);
