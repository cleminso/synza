import { deepStrictEqual } from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Predicate, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, JazzError, JazzWriteRejected } from "jazz-tools/effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { feature, plan } from "synza";
import { createSynza } from "synza/effect";

import { catalogProvider } from "#catalog/publication.ts";
import { customerProvider } from "#customer/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import type { SynzaEntitlement } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { paymentMethods } from "#payment-method/observations.ts";
import { purchaseProvider } from "#purchase/provider.ts";
import { errorCode } from "#setup/error.ts";
import { apiVersion } from "#setup/protocol.ts";
import { stripeProvider } from "#setup/provider.ts";
import { webhookRequest } from "#webhook/events.ts";

import { notifyAccepted } from "../../../synza/src/api/notifications.ts";
import type { Handlers } from "../../../synza/src/api/notifications.ts";
import { syncCatalog } from "../../../synza/src/catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { deleteCustomer } from "../../../synza/src/customer/operations.ts";
import { check, report } from "../../../synza/src/entitlement/usage.ts";
import type { PurchaseInput, PurchaseKey } from "../../../synza/src/purchase/contracts.ts";
import { purchase } from "../../../synza/src/purchase/operations.ts";
import { getPurchase, listPurchases } from "../../../synza/src/purchase/read.ts";
import { free } from "../../../synza/test/customer/free.ts";
import { localSubscriptions, saveCustomer } from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";
import { customerWithDefault, rejectCard } from "../payment-method/card.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const buyer = { customerId: "workspace" };
const buy = { ...buyer, planId: "pack" };
const usage = { ...buyer, featureId: "credits" };
const checkout = {
  ...buy,
  interaction: "hosted",
  successUrl: "https://shop.test/done",
  cancelUrl: "https://shop.test/cart",
} as const;

function stripeShop() {
  const intent = {
    object: "payment_intent",
    id: "pi_pack",
    customer: "cus_buyer",
    currency: "usd",
    amount: 200,
    amount_received: 0,
    status: "processing",
    metadata: { synza_purchase_id: "" },
    next_action: { type: "use_stripe_sdk" },
    client_secret: "pi_pack_secret",
  };
  const session = {
    object: "checkout.session",
    id: "cs_pack",
    mode: "payment",
    customer: "cus_buyer",
    currency: "usd",
    status: "open",
    payment_status: "unpaid",
    amount_total: 200,
    url: "https://checkout.stripe.com/pack",
    client_reference_id: "",
    success_url: checkout.successUrl,
    cancel_url: checkout.cancelUrl,
    payment_intent: null,
  };
  const items = {
    object: "list",
    has_more: false,
    data: [{ price: { id: "price_pack", currency: "usd" }, currency: "usd", quantity: 1 }],
  };
  const shop = {
    intent,
    session,
    items,
    loseResponse: false,
    failIntentRead: false,
    failCheckoutRead: false,
    omitItems: false,
    itemsResponse: () => Response.json(items),
    sessionReference: undefined as string | undefined,
    preference: () => customerWithDefault(intent.customer, "pm_card"),
    preferenceReads: 0,
    requests: 0,
    sessionLookups: new Array<string | null>(),
    sessions: { object: "list", data: [session], has_more: false },
    invoicePayments: new Array<object>(),
    invoiceLookups: new Array<string | null>(),
    intentResponse: (): Response | Promise<Response> => Response.json(intent),
    rejectedCard: false,
    payments: new Array<Record<string, string>>(),
  };
  const connect = () =>
    stripeClient((method, path, body) => {
      shop.requests++;
      switch (`${method} ${path}`) {
        case "POST /v1/products":
          return Response.json({ id: "prod_pack" });
        case "POST /v1/prices":
          return Response.json({ id: "price_pack" });
        case "DELETE /v1/customers/cus_buyer":
          return Response.json({ object: "customer", id: "cus_buyer", deleted: true });
        case "POST /v1/customers":
          return Response.json({
            object: "customer",
            id: intent.customer,
            metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
          });
        case "POST /v1/payment_intents":
          shop.payments.push(Object.fromEntries(body));
          if (shop.rejectedCard) return rejectCard("payment_method");
          intent.metadata.synza_purchase_id = body.get("metadata[synza_purchase_id]") ?? "";
          return Response.json(shop.loseResponse ? {} : intent);
        case `GET /v1/customers/${intent.customer}`:
          shop.preferenceReads++;
          assert.strictEqual(body.get("expand[0]"), "invoice_settings.default_payment_method");
          return shop.preference();
        case "POST /v1/checkout/sessions":
          shop.payments.push(Object.fromEntries(body));
          session.client_reference_id =
            shop.sessionReference ?? body.get("client_reference_id") ?? "";
          return Response.json(
            shop.loseResponse
              ? {}
              : {
                  ...session,
                  ...(!shop.omitItems &&
                    body.get("expand[0]") === "line_items" && { line_items: items }),
                },
          );
        case `GET /v1/payment_intents/${intent.id}`:
          if (shop.failIntentRead)
            return Response.json(
              { error: { type: "api_error", message: "Private read failure" } },
              { status: 503 },
            );
          return shop.intentResponse();
        case "GET /v1/payment_intents":
          return Response.json({ object: "list", data: [intent], has_more: false });
        case "GET /v1/checkout/sessions":
          shop.sessionLookups.push(body.get("payment_intent"));
          return Response.json(shop.sessions);
        case "GET /v1/invoice_payments":
          assert.strictEqual(body.get("payment[type]"), "payment_intent");
          shop.invoiceLookups.push(body.get("payment[payment_intent]"));
          return Response.json({ object: "list", has_more: false, data: shop.invoicePayments });
        case "GET /v1/checkout/sessions/cs_pack":
          if (shop.failCheckoutRead) return Response.json({}, { status: 400 });
          return Response.json(session);
        case "GET /v1/checkout/sessions/cs_pack/line_items":
          if (shop.failCheckoutRead)
            return Response.json(
              { error: { type: "api_error", message: "Items unavailable" } },
              { status: 400 },
            );
          return shop.itemsResponse();
        default:
          throw new Error(`Unexpected Stripe request: ${method} ${path}`);
      }
    });
  return { shop, connect };
}

const store = Effect.fnUntraced(function* (
  includes = [credits({ limit: 1000 })],
  amount = 2,
  database?: JazzDb,
  on?: Handlers,
) {
  const db = database ?? (yield* memoryDatabase({ app, permissions }));
  const { shop, connect } = stripeShop();
  const client = connect();
  const plans = [plan({ id: "pack", prices: [{ amount }], includes })];
  const catalog = prepareCatalog(plans, "usd");
  const context = (db: JazzDb, stripe = client) => {
    const resources = { db, tables: app, stripe, catalog };
    const publication = catalogProvider(resources);
    return {
      db,
      tables: app,
      catalog,
      on,
      provider: {
        catalog: publication,
        subscription: localSubscriptions,
        purchase: purchaseProvider({ ...resources, mappings: publication.mappings }),
      },
      destinations: { trustedReturnOrigins: ["https://shop.test"], returnUrlBase: undefined },
    } as const;
  };
  const ctx = context(db);
  yield* syncCatalog({ ...ctx, storage: { type: "memory", appId: "shop" }, destination: "shop" });
  yield* saveCustomer(db, app, { id: buyer.customerId });
  const secret = "whsec_shop";
  const signedRequest = (
    id: string,
    type: string,
    options: { event?: Record<string, unknown>; signingSecret?: string },
  ) => {
    const object = type.startsWith("checkout.") ? shop.session : shop.intent;
    const body = JSON.stringify({
      id,
      object: "event",
      type,
      api_version: apiVersion,
      created: 100,
      livemode: false,
      data: { object },
      ...options.event,
    });
    const signature = client.webhooks.generateTestHeaderString({
      payload: body,
      secret: options.signingSecret ?? secret,
    });
    return new Request("https://shop.test/synza/webhook", {
      method: "POST",
      headers: { "stripe-signature": signature },
      body,
    });
  };
  const deliver = (
    id: string,
    type = "payment_intent.succeeded",
    options: { event?: Record<string, unknown>; signingSecret?: string; database?: JazzDb } = {},
  ) =>
    webhookRequest(
      {
        tables: app,
        stripe: client,
        db: options.database ?? db,
        mappings: ctx.provider.catalog.mappings,
        catalog,
      },
      { secret, livemode: false, account: "acct_shop" },
      signedRequest(id, type, options),
      (changes) => notifyAccepted({ ...ctx, db: options.database ?? db }, changes),
    );
  return {
    signedRequest,
    plans,
    context,
    connect,
    purchase: (input: PurchaseInput) => purchase(ctx, input),
    getPurchase: (input: PurchaseKey) => getPurchase(ctx, input),
    shop,
    deliver,
    receipts: db.all(app.synza_stripe_webhook_event),
    db,
    access: check({ db, tables: app, plans }, usage),
    spend: report({ db, tables: app, plans }, { ...usage, amount: 30 }),
    history: listPurchases(ctx, buyer),
    activity: db.all(app.synza_activity_log.where({ kind: "purchase.accepted" })),
    addCustomer: (id: string) => saveCustomer(db, app, { id }),
  };
});

// @lat: [[webhook#Commercial occurrences]]
// @lat: [[webhook#When handlers run]]
it.effect.each(["command", "delivery"])("reports a new Purchase once via %s", (path) =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (j) => Effect.promise(() => j.close()),
    );
    yield* Effect.promise(() => jazz.ready());
    const db = Jazz.fromDb((yield* Effect.promise(() => jazz.createClient())).db);
    const { shop, connect, plans, signedRequest, activity } = yield* store(undefined, 2, db);
    const named: unknown[] = [];
    const wildcard: unknown[] = [];
    const refresh = { customerId: buyer.customerId, subscriptions: [] };
    const billing = yield* createSynza({
      storage: { type: "host", load: () => ({ jazz, app }) },
      plans,
      on: {
        "customer.updated": ({ payload }) => {
          named.push(payload);
        },
        "purchase.accepted": ({ payload }) => {
          named.push(payload);
        },
        "*": ({ event }) => {
          wildcard.push(event);
        },
      },
      provider: stripeProvider({
        client: connect(),
        account: "acct_shop",
        livemode: false,
        webhookSecret: "whsec_shop",
      }),
    });
    const settle = () => Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    if (path === "command") settle();
    const { purchaseId, status } = yield* billing.purchase(buy);
    assert.strictEqual(status, path === "command" ? "accepted" : "pending");
    assert.lengthOf(named, path === "command" ? 2 : 0);
    assert.lengthOf(wildcard, named.length);
    settle();
    const send = (id: string) => billing.handler(signedRequest(id, "payment_intent.succeeded", {}));
    assert.strictEqual((yield* send("evt_paid")).status, 204);
    assert.lengthOf(named, 2);
    assert.lengthOf(wildcard, 2);
    assert.strictEqual((yield* send("evt_paid")).status, 204);
    assert.strictEqual((yield* send("evt_again")).status, 204);
    assert.strictEqual((yield* billing.purchase({ ...buyer, purchaseId })).status, "accepted");
    const [customer] = yield* db.all(app.synza_customer);
    const [row] = yield* db.all(app.synza_purchase);
    const events = yield* activity;
    assert.lengthOf(events, 1);
    const payload = {
      occurrenceId: events[0].id,
      recordedAt: events[0].recordedAt,
      customerId: buyer.customerId,
      synzaCustomerId: customer.id,
      purchaseId,
      planId: buy.planId,
      planVersionId: row.planVersionId,
      quantity: 1n,
      acceptedAt: row.acceptedAt,
    };
    assert.deepStrictEqual(named, [refresh, payload]);
    assert.deepStrictEqual(wildcard, [
      { name: "customer.updated", payload: refresh },
      { name: "purchase.accepted", payload },
    ]);
    // @lat: [[activity#Activity inspection]]
    const { acceptedAt, ...facts } = payload;
    const page = yield* billing.listActivity({
      customerId: buyer.customerId,
      kind: "purchase.accepted",
    });
    assert.deepStrictEqual(page.data, [
      { name: "purchase.accepted", payload: { ...facts, effectiveAt: acceptedAt } },
    ]);
    assert.deepStrictEqual(named, [refresh, payload]);
    assert.lengthOf(wildcard, 2);
  }),
);

const observedStore = Effect.fnUntraced(function* () {
  const calls: string[] = [];
  const on: Handlers = {
    "purchase.accepted": () => {
      calls.push("named");
    },
    "*": ({ event }) => {
      calls.push(event.name);
    },
  };
  return { ...(yield* store(undefined, 2, undefined, on)), calls };
});

// @lat: [[purchase#Payment interaction]]
it.effect.each(["direct", "hosted", "fallback", "refusal", "continuation"])(
  "Purchase execution costs: %s",
  (path) =>
    Effect.gen(function* () {
      const { context, db, shop, connect, purchase: start, calls } = yield* observedStore();
      const [customer] = yield* db.all(app.synza_customer);
      yield* customerProvider({ db, tables: app, stripe: connect() }).associate(customer);
      if (path === "fallback" || path === "refusal")
        shop.preference = () => customerWithDefault("cus_buyer", null);
      const pending = path === "continuation" ? yield* start(buy) : undefined;
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const input: PurchaseInput = pending
        ? { ...buyer, purchaseId: pending.purchaseId }
        : path === "refusal"
          ? { ...buy, interaction: "unattended", requestId: "refused" }
          : path === "hosted"
            ? { ...checkout, requestId: "order" }
            : { ...checkout, requestId: "order", interaction: "interactive" };

      const { measured, costs } = measureDatabase(db);
      const before = shop.requests;
      const command = purchase(context(measured), input);
      if (path === "refusal") {
        assert.strictEqual((yield* Effect.flip(command))._tag, "PaymentRequired");
      } else {
        const result = yield* command;
        assert.strictEqual(
          result.status,
          path === "hosted" || path === "fallback" ? "interaction_required" : "accepted",
        );
      }
      const requests = shop.requests - before;
      const [row] = yield* db.all(app.synza_purchase);
      assert.strictEqual(
        row.route,
        path === "refusal"
          ? "unavailable"
          : path === "hosted" || path === "fallback"
            ? "hosted"
            : "direct",
      );
      assert.lengthOf(shop.payments, path === "refusal" ? 0 : 1);
      assert.deepStrictEqual(
        calls,
        path === "direct" || path === "continuation"
          ? ["customer.updated", "named", "purchase.accepted"]
          : [],
      );
      if (process.env.SYNZA_PURCHASE_COSTS) console.info(path, { ...costs, requests });
    }),
);

// Count executed Jazz effects, including transaction retries. Exclude setup and assertions.
function measureDatabase(db: JazzDb) {
  const costs = { transactions: 0, reads: 0, writes: 0 };
  const count = <A, E, R>(kind: keyof typeof costs, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      costs[kind]++;
      return effect;
    });
  const measure = (tx: JazzTransaction): JazzTransaction => ({
    ...tx,
    all: (...args) => count("reads", tx.all(...args)),
    one: (...args) => count("reads", tx.one(...args)),
    insert: (...args) => count("writes", tx.insert(...args)),
    upsert: (...args) => count("writes", tx.upsert(...args)),
    update: (...args) => count("writes", tx.update(...args)),
    delete: (...args) => count("writes", tx.delete(...args)),
    restore: (...args) => count("writes", tx.restore(...args)),
  });
  const measured: JazzDb = {
    ...db,
    all: (...args) => count("reads", db.all(...args)),
    one: (...args) => count("reads", db.one(...args)),
    insert: (...args) => count("writes", db.insert(...args)),
    upsert: (...args) => count("writes", db.upsert(...args)),
    update: (...args) => count("writes", db.update(...args)),
    delete: (...args) => count("writes", db.delete(...args)),
    restore: (...args) => count("writes", db.restore(...args)),
    transaction: (body, options) =>
      count(
        "transactions",
        db.transaction((tx) => body(measure(tx)), options),
      ),
    serializableTransaction: (body) =>
      count(
        "transactions",
        db.serializableTransaction((tx) => body(measure(tx))),
      ),
  };
  return { measured, costs };
}

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["unavailable", "conflict", "paid", "missing items"])(
  "Purchase webhook costs: %s",
  (path) =>
    Effect.gen(function* () {
      const { db, purchase, shop, deliver, activity, receipts, calls } = yield* observedStore();
      const rejected = path === "unavailable" || path === "conflict";
      if (path === "unavailable") {
        shop.preference = () => customerWithDefault("cus_buyer", null);
        yield* Effect.flip(purchase({ ...buy, interaction: "unattended", requestId: "refused" }));
      } else {
        yield* purchase(path === "conflict" ? buy : checkout);
      }
      const [row] = yield* db.all(app.synza_purchase);
      const bindings = yield* db.all(app.synza_stripe_purchase);
      const claim = path === "conflict" ? "018c9575-bec4-7382-b79c-8f17102dfe48" : row.id;
      shop.intent.metadata.synza_purchase_id = claim;
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: shop.intent.id,
      });
      const object = rejected
        ? { object: "payment_intent", id: shop.intent.id, metadata: shop.intent.metadata }
        : { ...shop.session, line_items: path === "paid" ? shop.items : undefined };
      const { measured, costs } = measureDatabase(db);
      const before = shop.requests;
      const result = yield* Effect.result(
        deliver("evt_cost", rejected ? "payment_intent.succeeded" : "checkout.session.completed", {
          database: measured,
          event: { data: { object } },
        }),
      );
      const requests = shop.requests - before;
      if (process.env.SYNZA_PURCHASE_COSTS) console.info(path, { ...costs, requests });
      if (rejected) {
        if (result._tag !== "Failure") return assert.fail("Expected attribution failure");
        assert.strictEqual(result.failure._tag, "PaymentReferenceConflict");
        assert.deepInclude((yield* receipts)[0], {
          status: "failed",
          lastFailureCode: "ATTRIBUTION",
        });
        assert.deepStrictEqual(yield* db.all(app.synza_stripe_purchase), bindings);
        assert.deepStrictEqual(yield* db.all(app.synza_purchase), [row]);
        assert.isEmpty(yield* db.all(app.synza_entitlement));
        assert.isEmpty(yield* activity);
      } else {
        assert.strictEqual(result._tag, "Success");
        assert.lengthOf(yield* activity, 1);
        assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
      }
      assert.strictEqual(requests, path === "missing items" ? 1 : 0);
      assert.deepStrictEqual(
        calls,
        rejected ? [] : ["customer.updated", "named", "purchase.accepted"],
      );
      // @lat: [[webhookProcessing#Receipt and effect acceptance]]
      if (path === "paid") {
        const replay = measureDatabase(db);
        const accepted = yield* receipts;
        yield* deliver("evt_cost", "checkout.session.completed", {
          database: replay.measured,
          event: { data: { object } },
        });
        assert.deepStrictEqual(replay.costs, { reads: 1, writes: 0, transactions: 0 });
        const mismatch = yield* Effect.flip(deliver("evt_cost", "payment_intent.succeeded"));
        assert.strictEqual(mismatch._tag, "InvalidReceipt");
        assert.deepStrictEqual(yield* receipts, accepted);
        assert.strictEqual(shop.requests, before);
        assert.deepStrictEqual(calls, ["customer.updated", "named", "purchase.accepted"]);
      }
    }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect(
  "a signed Session claim cannot replace the retained Session even if Stripe is unavailable",
  () =>
    Effect.gen(function* () {
      const { db, purchase, shop, deliver, activity } = yield* store();
      const { purchaseId } = yield* purchase(checkout);
      const bindings = yield* db.all(app.synza_stripe_purchase);
      const before = shop.requests;
      shop.failCheckoutRead = true;
      const object = {
        object: "checkout.session",
        mode: "payment",
        id: "cs_other",
        client_reference_id: purchaseId,
      };
      const error = yield* Effect.flip(
        deliver("evt_wrong_session", "checkout.session.completed", { event: { data: { object } } }),
      );
      assert.strictEqual(error._tag, "PaymentReferenceConflict");
      assert.strictEqual(shop.requests, before);
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_purchase), bindings);
      assert.isNull((yield* db.all(app.synza_purchase))[0].acceptedAt);
      assert.isEmpty(yield* activity);
      assert.isEmpty(yield* db.all(app.synza_entitlement));
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect.each(["direct", "hosted"])(
  "a wrong %s retrieval leaves the original payment uncertain",
  (route) =>
    Effect.gen(function* () {
      const { db, purchase, shop, activity } = yield* store();
      const { purchaseId } = yield* purchase(route === "direct" ? buy : checkout);
      const bindings = yield* db.all(app.synza_stripe_purchase);
      shop.intentResponse = () =>
        Response.json({
          ...shop.intent,
          id: "pi_other",
          status: "succeeded",
          amount_received: 200,
        });
      Object.assign(shop.session, {
        id: "cs_other",
        status: "complete",
        payment_status: "paid",
        line_items: shop.items,
      });
      const failure = yield* Effect.flip(purchase({ ...buyer, purchaseId }));
      assert.deepInclude(failure, { _tag: "PaymentMismatch", purchaseId });
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_purchase), bindings);
      assert.isEmpty(yield* activity);
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.lengthOf(shop.payments, 1);
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect("Checkout continuation finds the Session from a retained Intent alone", () =>
  Effect.gen(function* () {
    const { db, purchase, shop, activity } = yield* store();
    const { purchaseId } = yield* purchase(checkout);
    const [binding] = yield* db.all(app.synza_stripe_purchase);
    yield* db.update(app.synza_stripe_purchase, binding.id, {
      stripeCheckoutSessionId: null,
      stripePaymentIntentId: shop.intent.id,
    });
    Object.assign(shop.session, {
      payment_intent: shop.intent.id,
      status: "complete",
      payment_status: "paid",
      client_reference_id: null,
      line_items: shop.items,
    });
    const before = shop.requests;
    const result = yield* purchase({ ...buyer, purchaseId });
    assert.strictEqual(result.status, "accepted");
    assert.deepStrictEqual(shop.sessionLookups, [shop.intent.id]);
    assert.strictEqual(shop.requests - before, 1);
    assert.deepInclude((yield* db.all(app.synza_stripe_purchase))[0], {
      purchaseId,
      stripePaymentIntentId: shop.intent.id,
      stripeCheckoutSessionId: shop.session.id,
    });
    assert.lengthOf(shop.payments, 1);
    assert.lengthOf(yield* activity, 1);
  }),
);

// @lat: [[purchase#Buy a Plan]]
it.effect("distinguishes unavailable offers from ready Plans that are not one-time", () =>
  Effect.gen(function* () {
    const { db, shop, context } = yield* store();
    const plans = [
      plan({ id: "free" }),
      plan({ id: "monthly", prices: [{ amount: 2, interval: "month" }] }),
      plan({ id: "quarterly", prices: [{ amount: 6, interval: "month", intervalCount: 3 }] }),
      plan({
        id: "cycles",
        prices: [
          { amount: 2, interval: "month" },
          { amount: 20, interval: "year" },
        ],
      }),
    ];
    const ctx = { ...context(db), catalog: prepareCatalog(plans, "usd") };
    const refused = (planId: string) => Effect.flip(purchase(ctx, { ...buyer, planId }));
    for (const { id } of plans)
      assert.strictEqual((yield* refused(id))._tag, "PurchaseResourceNotFound");
    for (const entry of ctx.catalog.entries) {
      if (!entry.plan.prices) continue;
      yield* acceptVersion(db, app, entry, "usd");
      assert.strictEqual((yield* refused(entry.plan.id))._tag, "PurchaseResourceNotFound");
    }
    yield* syncCatalog({ ...ctx, storage: { type: "memory", appId: "shop" }, destination: "shop" });
    const requests = shop.requests;
    for (const { id } of plans)
      assert.strictEqual((yield* refused(id))._tag, "InvalidPurchaseInput");
    assert.strictEqual((yield* refused("pack"))._tag, "PurchaseResourceNotFound");
    assert.strictEqual(shop.requests, requests);
    assert.isEmpty(yield* db.all(app.synza_purchase));
  }),
);

// @lat: [[purchase#Accept payment]]
it.effect.each(["preparation", "synchronization", "acceptance"] as const)(
  "Customer replacement cannot redirect %s",
  (stage) =>
    Effect.gen(function* () {
      const { db, context, connect, shop, addCustomer, activity, access } = yield* store();
      const provider = customerProvider({ db, tables: app, stripe: connect() });
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const replace = Effect.gen(function* () {
        yield* deleteCustomer(
          { db, tables: app, provider: { customer: provider } },
          { id: buyer.customerId },
        );
        yield* addCustomer(buyer.customerId);
      }).pipe(Effect.orDie);
      let replaced = false;
      const ctx = context({
        ...db,
        serializableTransaction: (body) =>
          db
            .serializableTransaction((tx) =>
              body(tx).pipe(
                Effect.tap(() => {
                  if (
                    replaced ||
                    stage === "synchronization" ||
                    (stage === "acceptance" && !shop.payments.length)
                  )
                    return Effect.void;
                  return Effect.fail(
                    new JazzWriteRejected({
                      transactionId: "tx",
                      code: "serialization_conflict",
                      reason: "concurrent deletion",
                    }),
                  );
                }),
              ),
            )
            .pipe(
              Effect.tapError((error) => {
                if (replaced || !(error instanceof JazzWriteRejected)) return Effect.void;
                replaced = true;
                return replace;
              }),
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (
                    replaced ||
                    stage !== "synchronization" ||
                    !(yield* db.all(app.synza_stripe_customer)).length
                  )
                    return;
                  replaced = true;
                  yield* replace;
                }),
              ),
            ),
      });
      const error = yield* Effect.flip(purchase(ctx, buy));
      assert.isTrue(replaced);
      assert.strictEqual(
        error._tag,
        stage === "acceptance" ? "InvalidPurchase" : "ChangedCustomer",
      );
      assert.lengthOf(shop.payments, stage === "acceptance" ? 1 : 0);
      const purchases = yield* db.all(app.synza_purchase);
      assert.isEmpty(purchases);
      const bindings = yield* db.all(app.synza_stripe_purchase);
      assert.isEmpty(bindings);
      const events = yield* activity;
      assert.isEmpty(events);
      const { allowed } = yield* access;
      assert.isFalse(allowed);
    }),
);

// @lat: [[purchase#Buy a Plan]]
it.effect.each(["interactive", "unattended"] as const)(
  "concurrent submissions bind one intent before dispatch: interactive vs %s",
  (interaction) =>
    Effect.gen(function* () {
      const { db, context, shop, activity, access } = yield* store();
      const ctx = context(db);
      const intent = { ...buy, requestId: "recharge" };
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const ready = yield* Deferred.make<void>();
      let selections = 0;
      const payments = ctx.provider.purchase;
      const gated = {
        ...payments,
        eligibleRoute: (...args: Parameters<typeof payments.eligibleRoute>) =>
          payments.eligibleRoute(...args).pipe(
            Effect.tap(() => {
              selections++;
              return selections === 2
                ? Effect.asVoid(Deferred.succeed(ready, undefined))
                : Deferred.await(ready);
            }),
          ),
      };
      const worker = { ...ctx, provider: { ...ctx.provider, purchase: gated } };
      const requirements = ["interactive", interaction] as const;
      const results = yield* Effect.forEach(
        requirements,
        (requirement) => Effect.result(purchase(worker, { ...intent, interaction: requirement })),
        { concurrency: 2 },
      );
      const rows = yield* db.all(app.synza_purchase);
      assert.lengthOf(rows, 1);
      assert.lengthOf(shop.payments, 1);
      const events = yield* activity;
      assert.lengthOf(events, 1);
      assert.isTrue(results.some((result) => result._tag === "Success"));
      assert.strictEqual(
        shop.payments[0].off_session,
        rows[0].interaction === "unattended" ? "true" : undefined,
      );
      for (const [index, result] of results.entries()) {
        if (requirements[index] !== rows[0].interaction) {
          if (result._tag !== "Failure") return assert.fail("Conflicting caller succeeded");
          assert.deepInclude(result.failure, { _tag: "PurchaseConflict", purchaseId: rows[0].id });
        } else if (result._tag === "Success") {
          assert.strictEqual(result.success.purchaseId, rows[0].id);
        } else {
          assert.deepInclude(result.failure, { _tag: "PaymentNotLocated", purchaseId: rows[0].id });
        }
      }
      const replay = yield* purchase({ ...ctx, catalog: prepareCatalog([], "usd") }, intent);
      assert.deepInclude(replay, { purchaseId: rows[0].id, status: "accepted" });
      const conflict = yield* Effect.flip(purchase(ctx, { ...intent, planId: "other" }));
      assert.strictEqual(conflict._tag, "PurchaseConflict");
      const invalid = yield* Effect.flip(
        purchase(ctx, { ...buyer, purchaseId: rows[0].id, requestId: intent.requestId }),
      );
      assert.strictEqual(invalid._tag, "InvalidPurchaseInput");
      assert.lengthOf(shop.payments, 1);
      const { balance } = yield* access;
      assert.deepStrictEqual(balance, { remaining: 1000n });
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect("definitive failure does not release an intent", () =>
  Effect.gen(function* () {
    const { purchase, shop, activity } = yield* store();
    shop.intent.status = "canceled";
    const intent = { ...buy, requestId: "failed" };
    const first = yield* Effect.flip(purchase(intent));
    const replay = yield* Effect.flip(purchase(intent));
    assert.strictEqual(first._tag, "PaymentRequired");
    deepStrictEqual(replay, first);
    assert.lengthOf(shop.payments, 1);
    const events = yield* activity;
    assert.isEmpty(events);
  }),
);

// @lat: [[purchase#Grant access or units]]
it.effect("settles the original allowance after another version reuses its Checkout Price", () =>
  Effect.gen(function* () {
    const { db, context, shop, access } = yield* store();
    const ctx = context(db);
    const { purchaseId } = yield* purchase(ctx, checkout);
    const before = shop.requests;
    const plans = [
      plan({ id: "pack", prices: [{ amount: 2 }], includes: [credits({ limit: 2000 })] }),
    ];
    const catalog = prepareCatalog(plans, "usd");
    const result = yield* syncCatalog({
      db,
      tables: app,
      provider: ctx.provider,
      storage: { type: "memory", appId: "shop" },
      destination: "shop",
      catalog,
    });
    assert.isEmpty(result.warnings);
    assert.strictEqual(shop.requests, before);
    const rows = yield* db.all(app.synza_stripe_plan);
    assert.deepStrictEqual(
      rows.map((r) => r.stripePriceId),
      ["price_pack", "price_pack"],
    );
    assert.notStrictEqual(rows[0].planVersionId, rows[1].planVersionId);
    Object.assign(shop.session, { status: "complete", payment_status: "paid" });
    const settled = yield* purchase({ ...ctx, catalog }, { ...buyer, purchaseId });
    assert.strictEqual(settled.status, "accepted");
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.deepStrictEqual((yield* getPurchase(ctx, { ...buyer, purchaseId }))?.includes, [
      { featureId: "credits", limit: 1000n },
    ]);
  }),
);

// @lat: [[purchase#Grant access or units]]
it.effect.each(["direct", "checkout"] as const)("captures quantity across %s settlement", (route) =>
  Effect.gen(function* () {
    // @lat: [[webhook#Commercial occurrences]]
    const quantities: [string, bigint][] = [];
    const { db, context, shop, activity, access } = yield* store(undefined, 0.01, undefined, {
      "purchase.accepted": ({ payload }) => {
        quantities.push(["named", payload.quantity]);
      },
      "*": ({ event }) => {
        if (event.name === "purchase.accepted") quantities.push(["*", event.payload.quantity]);
      },
    });
    const ctx = context(db);
    const enabled = {
      ...ctx,
      catalog: prepareCatalog([{ ...ctx.catalog.entries[0].plan, allowQuantity: true }], "usd"),
    };
    const input = { ...(route === "direct" ? buy : checkout), quantity: 100, requestId: "units" };
    const disabled = yield* Effect.flip(purchase(ctx, input));
    assert.strictEqual(disabled._tag, "InvalidPurchaseInput");
    yield* Effect.flip(purchase(enabled, { ...input, quantity: 49 }));
    yield* Effect.flip(purchase(enabled, { ...input, quantity: 100_000_000 }));
    assert.isEmpty(shop.payments);
    Object.assign(shop.intent, { amount: 100 });
    shop.items.data[0].quantity = 100;
    const { purchaseId } = yield* purchase(enabled, input);
    if (route === "direct") {
      assert.strictEqual(shop.payments[0].amount, "100");
      Object.assign(shop.intent, { status: "succeeded", amount_received: 100 });
    } else {
      assert.strictEqual(shop.payments[0]["line_items[0][quantity]"], "100");
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        amount_total: 100,
      });
      shop.items.data[0].quantity = 1;
      yield* Effect.flip(purchase(ctx, { ...buyer, purchaseId }));
      const { allowed } = yield* access;
      assert.isFalse(allowed);
      shop.items.data[0].quantity = 100;
    }
    const conflict = yield* Effect.flip(purchase(ctx, { ...input, quantity: 99 }));
    assert.strictEqual(conflict._tag, "PurchaseConflict");
    assert.isEmpty(quantities);
    const settled = yield* purchase(ctx, input);
    assert.strictEqual(settled.status, "accepted");
    assert.deepStrictEqual(quantities, [
      ["named", 100n],
      ["*", 100n],
    ]);
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 100000n });
    const before = shop.requests;
    const detail = yield* getPurchase(ctx, { ...buyer, purchaseId });
    assert.deepInclude(detail, {
      purchaseId,
      requestId: "units",
      quantity: 100n,
      unitAmount: 1n,
      amount: 100n,
      includes: [{ featureId: "credits", limit: 100000n }],
    });
    const page = yield* listPurchases(ctx, buyer);
    assert.deepStrictEqual(page.data, [detail]);
    assert.strictEqual(shop.requests, before);
    const grants = yield* db.all(app.synza_entitlement.where({ purchaseId }));
    assert.lengthOf(grants, 1);
    const [event] = yield* activity;
    // @lat: [[storage#Exact quantity representation]]
    assert.deepStrictEqual(event.details, { quantity: "100" });
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[purchase#Grant access or units]]
it.effect("rejects an unsafe effective allowance before payment", () =>
  Effect.gen(function* () {
    const { db, context, shop } = yield* store([credits({ limit: Number.MAX_SAFE_INTEGER })]);
    const ctx = context(db);
    const catalog = prepareCatalog(
      [{ ...ctx.catalog.entries[0].plan, allowQuantity: true }],
      "usd",
    );
    for (const quantity of [0, -1, 0.5, 2]) {
      const error = yield* Effect.flip(purchase({ ...ctx, catalog }, { ...buy, quantity }));
      assert.strictEqual(error._tag, "InvalidPurchaseInput");
    }
    assert.isEmpty(shop.payments);
    const purchases = yield* db.all(app.synza_purchase);
    assert.isEmpty(purchases);
  }),
);

// @lat: [[purchase#Buy a Plan]]
it.effect("an intent belongs only to the native Customer and quantity survives deletion", () =>
  Effect.gen(function* () {
    const { db, context, connect, shop, activity, addCustomer } = yield* store([]);
    const ctx = context(db);
    const catalog = prepareCatalog(
      [plan({ id: "pack", prices: [{ amount: 2 }], allowQuantity: true })],
      "usd",
    );
    const intent = { ...buy, requestId: "license", quantity: 3 };
    Object.assign(shop.intent, { amount: 600, amount_received: 600, status: "succeeded" });
    const original = yield* purchase({ ...ctx, catalog }, intent);
    const [owner] = yield* db.all(app.synza_customer);
    yield* addCustomer("other");
    Object.assign(shop.intent, { customer: "cus_other" });
    Object.assign(shop.session, { customer: "cus_other" });
    shop.items.data[0].quantity = 3;
    const other = yield* purchase(
      { ...ctx, catalog },
      { ...checkout, ...intent, customerId: "other" },
    );
    assert.notStrictEqual(other.purchaseId, original.purchaseId);
    Object.assign(shop.session, { status: "complete", payment_status: "paid" });
    yield* purchase(ctx, { customerId: "other", purchaseId: other.purchaseId });
    // @lat: [[purchase#Read purchases]]
    for (const [customerId, expected] of [
      [buyer.customerId, original],
      ["other", other],
    ] as const) {
      const page = yield* listPurchases(ctx, { customerId, limit: 1 });
      assert.strictEqual(page.total, 1);
      assert.deepStrictEqual(
        page.data.map((item) => item.purchaseId),
        [expected.purchaseId],
      );
    }
    yield* deleteCustomer(
      {
        db,
        tables: app,
        provider: { customer: customerProvider({ db, tables: app, stripe: connect() }) },
      },
      { id: buyer.customerId },
    );
    const events = yield* activity;
    assert.deepInclude(
      events.find((item) => item.purchaseId === original.purchaseId),
      { purchaseId: original.purchaseId, details: { quantity: "3" } },
    );
    yield* addCustomer(buyer.customerId);
    Object.assign(shop.intent, { customer: "cus_new", id: "pi_new" });
    const replacement = yield* purchase({ ...ctx, catalog }, intent);
    const [current] = yield* db.all(app.synza_customer.where(buyer));
    assert.notStrictEqual(current.id, owner.id);
    assert.notStrictEqual(replacement.purchaseId, original.purchaseId);
    const [stored] = yield* db.all(app.synza_purchase.where({ id: replacement.purchaseId }));
    assert.deepInclude(stored, { synzaCustomerId: current.id });
    assert.lengthOf(shop.payments, 3);
  }),
);

// @lat: [[purchase#Payment interaction]]
it.effect("does not reserve an unavailable unattended payment without a request ID", () =>
  Effect.gen(function* () {
    const { purchase, db, shop, access, activity } = yield* store();
    shop.preference = () => customerWithDefault("cus_buyer", null);
    const error = yield* Effect.flip(purchase({ ...checkout, interaction: "unattended" }));
    assert.strictEqual(error._tag, "PaymentRequired");
    assert.isEmpty(yield* db.all(app.synza_purchase));
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
    assert.isEmpty(shop.payments);
    assert.isEmpty(yield* activity);
    assert.isFalse((yield* access).allowed);
  }),
);

// @lat: [[purchase#Payment interaction]]
it.effect("unattended payment never falls back to interaction or redirects a bound intent", () =>
  Effect.gen(function* () {
    const { purchase, shop, access, db } = yield* store();
    const intent = { ...checkout, interaction: "unattended", requestId: "topup" } as const;
    shop.preference = () => customerWithDefault("cus_buyer", null);
    const unavailable = yield* Effect.flip(purchase(intent));
    assert.strictEqual(unavailable._tag, "PaymentRequired");
    shop.preference = () => customerWithDefault("cus_buyer", "pm_card");
    const replay = yield* Effect.flip(purchase(intent));
    deepStrictEqual(replay, unavailable);
    const rows = yield* db.all(app.synza_purchase);
    assert.lengthOf(rows, 1);
    assert.strictEqual(rows[0].requestId, intent.requestId);
    assert.strictEqual(rows[0].route, "unavailable");
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
    assert.deepInclude(unavailable, { purchaseId: rows[0].id });
    assert.strictEqual(shop.preferenceReads, 1);
    assert.isEmpty(shop.payments);
    shop.intent.status = "requires_action";
    const challenge = yield* Effect.flip(purchase({ ...intent, requestId: "authorized" }));
    assert.strictEqual(challenge._tag, "PaymentRequired");
    assert.deepInclude(shop.payments[0], {
      confirm: "true",
      off_session: "true",
      payment_method: "pm_card",
    });
    const key = { ...buyer, purchaseId: shop.intent.metadata.synza_purchase_id };
    const resumed = yield* Effect.flip(purchase(key));
    assert.strictEqual(resumed._tag, "PaymentRequired");
    const conflict = yield* Effect.flip(purchase({ ...key, interaction: "interactive" }));
    assert.strictEqual(conflict._tag, "PurchaseConflict");
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const settled = yield* purchase(key);
    assert.strictEqual(settled.status, "accepted");
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[stripe#Payment route selection]]
it.effect("an unattended payment uses the current provider default, not stale display data", () =>
  Effect.gen(function* () {
    const { purchase, shop, db, access, deliver } = yield* store();
    const [owner] = yield* db.all(app.synza_customer);
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_customer, {
        synzaCustomerId: owner.id,
        stripeCustomerId: "cus_buyer",
      }),
    );
    yield* deliver("evt_old", "payment_method.attached", {
      event: {
        created: 100,
        data: {
          object: { object: "payment_method", type: "card", id: "pm_old", customer: "cus_buyer" },
        },
      },
    });
    yield* deliver("evt_default", "customer.updated", {
      event: {
        created: 101,
        data: {
          object: {
            object: "customer",
            id: "cus_buyer",
            invoice_settings: { default_payment_method: "pm_old" },
          },
        },
      },
    });
    const input = { ...buy, interaction: "unattended" } as const;
    const { data: displayed } = yield* db.serializableTransaction((tx) =>
      paymentMethods(app, tx, owner.id, 1, 0),
    );
    assert.deepInclude(displayed[0], { paymentMethodId: "pm_old", isDefault: true });
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const before = shop.requests;
    const settled = yield* purchase(input);
    assert.strictEqual(shop.requests - before, 2);
    assert.strictEqual(shop.payments[0].payment_method, "pm_card");
    assert.strictEqual(settled.status, "accepted");
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
    shop.preference = () => customerWithDefault("cus_buyer", "pm_bank", "us_bank_account");
    const missingCard = yield* Effect.flip(purchase(input));
    assert.strictEqual(missingCard._tag, "PaymentRequired");
    assert.lengthOf(shop.payments, 1);
    assert.strictEqual(shop.payments[0].off_session, "true");
  }),
);

// @lat: [[purchase#Grant access or units]]
it.effect("multiple lifetime licenses grant Boolean access once, with no balance", () =>
  Effect.gen(function* () {
    const { db, context, shop } = yield* store([]);
    const ctx = context(db);
    const flag = feature({ id: "lifetime", kind: "boolean" });
    const plans = [
      plan({ id: "license", allowQuantity: true, prices: [{ amount: 2 }], includes: [flag()] }),
    ];
    const catalog = prepareCatalog(plans, "usd");
    yield* syncCatalog({
      db,
      tables: app,
      storage: { type: "memory", appId: "shop" },
      destination: "shop",
      provider: ctx.provider,
      catalog,
    });
    Object.assign(shop.intent, { amount: 600, amount_received: 600, status: "succeeded" });
    const { purchaseId } = yield* purchase(
      { ...ctx, catalog },
      { ...buyer, planId: "license", quantity: 3 },
    );
    const allocations = yield* db.all(app.synza_entitlement.where({ purchaseId }));
    assert.lengthOf(allocations, 1);
    assert.deepInclude(allocations[0], { limit: null, balance: null });
    const { allowed } = yield* check(
      { db, tables: app, plans },
      { ...buyer, featureId: "lifetime" },
    );
    assert.isTrue(allowed);
  }),
);

// @lat: [[billingApi#Financial query pagination]]
it.effect("pages accepted purchases by acceptance date and descending ID through Effect", () =>
  Effect.gen(function* () {
    const { shop, connect } = stripeShop();
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (j) => Effect.promise(() => j.close()),
    );
    const billing = yield* createSynza({
      storage: { type: "host", load: () => ({ jazz, app }) },
      plans: [plan({ id: "pack", prices: [{ amount: 2 }], includes: [] })],
      provider: stripeProvider({
        client: connect(),
        account: "acct_shop",
        livemode: false,
        webhookSecret: "whsec_shop",
      }),
    });
    yield* billing.syncCatalog();
    yield* billing.upsertCustomer({ id: buyer.customerId });
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const first = yield* billing.purchase(buy);
    yield* TestClock.adjust(1000);
    shop.intent.id = "pi_second";
    const second = yield* billing.purchase(buy);
    shop.intent.id = "pi_third";
    const third = yield* billing.purchase(buy);
    shop.intent.id = "pi_pending";
    Object.assign(shop.intent, { status: "processing", amount_received: 0 });
    const pending = yield* billing.purchase(buy);
    assert.strictEqual(pending.status, "pending");
    // @lat: [[purchase#Purchase results]]
    Object.assign(shop.intent, { status: "succeeded", amount_received: -1 });
    const malformed = yield* Effect.flip(
      billing.purchase({ ...buyer, purchaseId: pending.purchaseId }),
    );
    assert.strictEqual(malformed.code, "OUTCOME_UNKNOWN");
    Object.assign(shop.intent, { status: "succeeded", amount_received: 199 });
    const underpaid = yield* Effect.flip(
      billing.purchase({ ...buyer, purchaseId: pending.purchaseId }),
    );
    assert.strictEqual(underpaid.code, "OUTCOME_UNKNOWN");
    Object.assign(shop.intent, { status: "canceled", amount_received: 0 });
    const canceled = yield* Effect.flip(
      billing.purchase({ ...buyer, purchaseId: pending.purchaseId }),
    );
    assert.strictEqual(canceled.code, "PAYMENT_REQUIRED");
    const requests = shop.requests;
    // @lat: [[customer#List payment methods]]
    const observer = yield* Effect.promise(() => jazz.createClient());
    const db = Jazz.fromDb(observer.db);
    const [owner] = yield* db.all(app.synza_stripe_customer);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.update(app.synza_stripe_customer, owner.id, {
          observedDefaultStripePaymentMethodId: "pm_b",
          preferenceObservedAt: new Date(0),
        });
        for (const stripePaymentMethodId of ["pm_b", "pm_a"])
          yield* tx.insert(app.synza_stripe_payment_method, {
            synzaCustomerId: owner.synzaCustomerId,
            stripePaymentMethodId,
            type: "card",
            observedAt: new Date(0),
          });
      }),
    );
    const methods = yield* billing.listPaymentMethods({ ...buyer, limit: 1 });
    assert.deepInclude(methods, { total: 2, hasMore: true });
    assert.deepInclude(methods.data[0], { paymentMethodId: "pm_a", isDefault: false });
    const lastMethod = yield* billing.listPaymentMethods({ ...buyer, limit: 1, offset: 1 });
    assert.deepInclude(lastMethod, { total: 2, hasMore: false });
    assert.deepInclude(lastMethod.data[0], { paymentMethodId: "pm_b", isDefault: true });
    const missingCustomer = yield* Effect.flip(
      billing.listPaymentMethods({ customerId: "missing" }),
    );
    assert.strictEqual(missingCustomer.code, "NOT_FOUND");
    const invalidLimit = yield* Effect.flip(billing.listPaymentMethods({ ...buyer, limit: 0 }));
    assert.strictEqual(invalidLimit.code, "INVALID_INPUT");
    const expected = [second.purchaseId, third.purchaseId].sort().reverse();
    const page = yield* billing.listPurchases({ ...buyer, limit: 2 });
    assert.deepStrictEqual(
      page.data.map((row) => row.purchaseId),
      expected,
    );
    assert.deepInclude(page, { total: 3, offset: 0, limit: 2, hasMore: true });
    assert.deepStrictEqual(page.data[0].acceptedAt, page.data[1].acceptedAt);
    const last = yield* billing.listPurchases({ ...buyer, limit: 2, offset: 2 });
    assert.deepStrictEqual(
      last.data.map((row) => row.purchaseId),
      [first.purchaseId],
    );
    assert.deepInclude(last, { total: 3, hasMore: false });
    const past = yield* billing.listPurchases({ ...buyer, offset: 4 });
    assert.deepInclude(past, { data: [], total: 3, hasMore: false, limit: 50 });
    const detail = yield* billing.getPurchase({ ...buyer, purchaseId: first.purchaseId });
    assert.deepInclude(detail, {
      purchaseId: first.purchaseId,
      planId: buy.planId,
      quantity: 1n,
      unitAmount: 200n,
      amount: 200n,
      currency: "usd",
      includes: [],
    });
    assert.deepStrictEqual(detail, last.data[0]);
    assert.strictEqual(shop.requests, requests);
  }),
);

// @lat: [[purchase#Accept payment]]
it.effect("accepts a settled creation response once without a follow-up read", () =>
  Effect.gen(function* () {
    const { purchase, shop, access, activity } = yield* store();
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    shop.failIntentRead = true;
    const result = yield* purchase(buy);
    assert.strictEqual(result.status, "accepted");
    const replay = yield* purchase({ ...buyer, purchaseId: result.purchaseId });
    assert.deepStrictEqual(replay, result);
    assert.lengthOf(shop.payments, 1);
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
    const events = yield* activity;
    assert.lengthOf(events, 1);
  }),
);

// @lat: [[stripe#Payment route selection]]
it.effect("a failed default lookup cannot authorize Checkout or an unavailable route", () =>
  Effect.gen(function* () {
    const { purchase, db, shop } = yield* store();
    shop.preference = () =>
      Response.json({ error: { type: "api_error", message: "unavailable" } }, { status: 503 });
    for (const interaction of ["interactive", "unattended"] as const) {
      const failure = yield* Effect.flip(purchase({ ...checkout, interaction }));
      assert.strictEqual(errorCode(failure), "SERVICE_UNAVAILABLE");
    }
    shop.preference = () =>
      Response.json({ id: "cus_buyer", object: "customer", invoice_settings: {} });
    const malformed = yield* Effect.flip(purchase({ ...checkout, interaction: "interactive" }));
    assert.strictEqual(malformed._tag, "InvalidStripeResponse");
    shop.preference = () =>
      Response.json({
        object: "customer",
        id: "cus_buyer",
        invoice_settings: {
          default_payment_method: {
            object: "payment_method",
            type: "card",
            customer: "cus_other",
            id: "pm_other",
          },
        },
      });
    const foreign = yield* Effect.flip(purchase(buy));
    assert.strictEqual(foreign._tag, "InvalidStripeResponse");
    assert.isEmpty(shop.payments);
    const purchases = yield* db.all(app.synza_purchase);
    assert.isEmpty(purchases);
    const bindings = yield* db.all(app.synza_stripe_purchase);
    assert.isEmpty(bindings);
    const before = shop.preferenceReads;
    const hosted = yield* purchase(checkout);
    assert.strictEqual(hosted.status, "interaction_required");
    assert.strictEqual(shop.preferenceReads, before);
  }),
);

// @lat: [[stripe#Payment route selection]]
it.effect("a rejected card preserves the original payment without cleanup or substitution", () =>
  Effect.gen(function* () {
    const { purchase, shop, db } = yield* store();
    const [owner] = yield* db.all(app.synza_customer);
    const synzaCustomerId = owner.id;
    const observedAt = new Date(1000);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.insert(app.synza_stripe_customer, {
          synzaCustomerId,
          stripeCustomerId: "cus_buyer",
          observedDefaultStripePaymentMethodId: "pm_card",
          preferenceObservedAt: observedAt,
        });
        yield* tx.insert(app.synza_stripe_payment_method, {
          synzaCustomerId,
          stripePaymentMethodId: "pm_card",
          type: "card",
          observedAt,
        });
      }),
    );
    const links = yield* db.all(app.synza_stripe_customer);
    const methods = yield* db.all(app.synza_stripe_payment_method);
    const before = shop.requests;
    shop.rejectedCard = true;
    const error = yield* Effect.flip(purchase(buy));
    if (error._tag !== "PaymentDispatchUnknown")
      return assert.fail("Expected the original dispatch failure");
    assert.lengthOf(shop.payments, 1);
    assert.strictEqual(shop.preferenceReads, 1);
    assert.strictEqual(shop.requests - before, 2);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_customer), links);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_payment_method), methods);
    const [payment] = yield* db.all(app.synza_purchase);
    assert.deepInclude(payment, { id: error.purchaseId, route: "direct" });
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
  }),
);

// @lat: [[purchase#Read purchases]]
it.effect("a settled payment stays pending until acceptance; only its owner can read it", () =>
  Effect.gen(function* () {
    const { purchase, getPurchase, addCustomer, history, shop, access } = yield* store();
    const { purchaseId } = yield* purchase(buy);
    assert.deepInclude(shop.payments[0], {
      customer: "cus_buyer",
      amount: "200",
      currency: "usd",
      payment_method: "pm_card",
      "metadata[synza_purchase_id]": purchaseId,
    });
    const key = { ...buyer, purchaseId };
    yield* addCustomer("other");
    shop.intent.status = "succeeded";
    shop.intent.amount_received = 200;
    const foreign = yield* getPurchase({ customerId: "other", purchaseId });
    assert.isNull(foreign);
    const before = shop.requests;
    const local = yield* getPurchase(key);
    assert.deepInclude(local, { purchaseId, acceptedAt: null });
    assert.notProperty(local, "paymentUrl");
    assert.notProperty(local, "requiredAction");
    assert.strictEqual(shop.requests, before);
    const pending = yield* history;
    assert.strictEqual(pending.total, 0);
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    const settled = yield* purchase(key);
    assert.strictEqual(settled.status, "accepted");
    const accepted = yield* history;
    assert.deepInclude(accepted.data[0], {
      purchaseId,
      planId: "pack",
      amount: 200n,
      currency: "usd",
    });
  }),
);

// @lat: [[billingApi#Customer resolution]]
it.effect("executes the original Checkout command even if identify changes its copy", () =>
  Effect.gen(function* () {
    const { shop, connect } = stripeShop();
    const billing = yield* createSynza({
      storage: { type: "memory" },
      plans: [plan({ id: "pack", prices: [{ amount: 2 }], allowQuantity: true })],
      trustedReturnOrigins: ["https://shop.test"],
      identify: ({ input }) => {
        Object.assign(input, {
          quantity: 2,
          successUrl: "https://denied.test",
          cancelUrl: "https://denied.test",
        });
        return { id: buyer.customerId };
      },
      provider: stripeProvider({
        client: connect(),
        account: "acct_shop",
        livemode: false,
        webhookSecret: "whsec_shop",
      }),
    });
    yield* billing.syncCatalog();
    const response = yield* billing.handler(
      new Request("https://shop.test/synza/api/purchase", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...checkout, quantity: 1 }),
      }),
    );
    assert.strictEqual(response.status, 200);
    assert.lengthOf(shop.payments, 1);
    assert.deepInclude(shop.payments[0], {
      "line_items[0][quantity]": "1",
      success_url: checkout.successUrl,
      cancel_url: checkout.cancelUrl,
    });
    // @lat: [[billingApi#Return destinations]]
    Object.assign(shop.session, { success_url: "https://denied.test" });
    const denied = yield* Effect.flip(
      billing.purchase({ ...buyer, purchaseId: shop.session.client_reference_id }),
    );
    assert.strictEqual(denied.code, "FORBIDDEN");
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[billingApi#Shared representations]]
it.effect(
  "sends only declared authentication fields and never repeats billing for invalid output",
  () =>
    Effect.gen(function* () {
      for (const invalid of [false, true]) {
        const { shop, connect } = stripeShop();
        shop.intent.status = "requires_action";
        const provider = stripeProvider({
          client: connect(),
          account: "acct_shop",
          livemode: false,
          webhookSecret: "whsec_shop",
        });
        const billing = yield* createSynza({
          storage: { type: "memory" },
          plans: [plan({ id: "pack", prices: [{ amount: 2 }] })],
          identify: () => ({ id: buyer.customerId }),
          provider: invalid
            ? {
                ...provider,
                actionSchema: Schema.Struct({ type: Schema.Literal("use_stripe_sdk") }),
              }
            : provider,
        });
        yield* billing.syncCatalog();
        const response = yield* billing.handler(
          new Request("https://shop.test/synza/api/purchase", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ planId: "pack" }),
          }),
        );
        const body = yield* Effect.promise(() => response.json());
        assert.lengthOf(shop.payments, 1);
        if (invalid) {
          assert.strictEqual(response.status, 500);
          assert.deepStrictEqual(body, {
            code: "INTERNAL_ERROR",
            message: "Billing could not complete the request.",
          });
        } else {
          assert.strictEqual(response.status, 200);
          assert.deepStrictEqual(body, {
            purchaseId: shop.intent.metadata.synza_purchase_id,
            status: "interaction_required",
            paymentUrl: null,
            requiredAction: {
              type: "use_stripe_sdk",
              paymentIntentId: "pi_pack",
              clientSecret: "pi_pack_secret",
            },
          });
        }
      }
    }),
);

// @lat: [[purchase#Purchase scenarios]]
it.effect("authentication continues the original charge; cancellation grants nothing", () =>
  Effect.gen(function* () {
    const { purchase, getPurchase, shop, access } = yield* store();
    shop.intent.status = "requires_action";
    const result = yield* purchase(buy);
    const key = { ...buyer, purchaseId: result.purchaseId };
    assert.deepInclude(result, {
      status: "interaction_required",
      paymentUrl: null,
      requiredAction: {
        type: "use_stripe_sdk",
        paymentIntentId: "pi_pack",
        clientSecret: "pi_pack_secret",
      },
    });
    const replay = yield* purchase(key);
    assert.deepStrictEqual(replay, result);
    Object.assign(shop.intent, { client_secret: null });
    const unavailable = yield* Effect.flip(purchase(key));
    assert.strictEqual(unavailable._tag, "PaymentRequired");
    Object.assign(shop.intent, { client_secret: 42 });
    const local = yield* getPurchase(key);
    assert.isNull(local?.acceptedAt);
    const malformed = yield* Effect.flip(purchase(key));
    assert.deepInclude(malformed, {
      _tag: "PaymentMismatch",
      purchaseId: result.purchaseId,
      field: "client_secret",
    });
    shop.intent.client_secret = "pi_pack_secret";
    shop.intent.status = "canceled";
    const canceled = yield* Effect.flip(purchase(key));
    assert.strictEqual(canceled._tag, "PaymentRequired");
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[webhookProcessing#Delivery verification]]
it.effect(
  "reject invalid signatures and foreign destinations before claiming or reading Stripe",
  () =>
    Effect.gen(function* () {
      const { deliver, receipts, shop } = yield* store();
      const before = shop.requests;
      const invalid = yield* Effect.flip(
        deliver("evt_unsigned", undefined, { signingSecret: "whsec_other" }),
      );
      assert.strictEqual(invalid._tag, "InvalidWebhookSignature");
      for (const [field, value] of Object.entries({
        account: "acct_other",
        context: "acct_other",
        livemode: true,
      })) {
        const id = `evt_${field}`;
        const failure = yield* Effect.flip(deliver(id, undefined, { event: { [field]: value } }));
        if (failure._tag !== "InvalidWebhookPayload")
          return assert.fail("Expected an invalid delivery");
        deepStrictEqual(failure.reason, { _tag: "Destination", field, eventId: id });
      }
      const recorded = yield* receipts;
      assert.isEmpty(recorded);
      assert.strictEqual(shop.requests, before);
    }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect("a failed receipt read does not record failure or delay redelivery", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, db, receipts, access, activity } = yield* store();
    yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const before = shop.requests;
    const failure = new JazzError({ operation: "all", cause: "unavailable" });
    const database: JazzDb = { ...db, all: () => Effect.fail(failure) };
    const lost = yield* Effect.flip(deliver("evt_lost", undefined, { database }));
    assert.strictEqual(lost, failure);
    assert.strictEqual(shop.requests, before);
    assert.isEmpty(yield* receipts);
    const failures = yield* db.all(
      app.synza_activity_log.where({ kind: "webhook.processing_failed" }),
    );
    assert.isEmpty(failures);
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    yield* deliver("evt_lost");
    const [processed] = yield* receipts;
    assert.deepInclude(processed, { status: "processed", lastFailureCode: null });
    assert.strictEqual(shop.requests, before);
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
    const events = yield* activity;
    assert.lengthOf(events, 1);
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("HTTP redelivery preserves consumption after a lost settlement verdict", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (j) => Effect.promise(() => j.close()),
    );
    yield* Effect.promise(() => jazz.ready());
    const observer = yield* Effect.promise(() => jazz.createClient());
    const db = Jazz.fromDb(observer.db);
    const { shop, connect, purchase, plans, signedRequest, receipts, activity, access, spend } =
      yield* store(undefined, 2, db);
    const { purchaseId } = yield* purchase(checkout);
    const eventId = "evt_lost_settlement";
    const object = {
      ...shop.session,
      status: "complete",
      payment_status: "paid",
      payment_intent: shop.intent.id,
      line_items: shop.items,
    };
    const provider = stripeProvider({
      client: connect(),
      account: "acct_shop",
      livemode: false,
      webhookSecret: "whsec_shop",
    });
    let lost = false;
    const purchases = db.all(app.synza_purchase);
    const loseCompletionVerdict = Effect.gen(function* () {
      if (lost) return;
      const [receipt] = yield* receipts;
      if (receipt?.stripeEventId !== eventId || receipt.status !== "processed") return;
      const [payment] = yield* purchases;
      if (payment?.id !== purchaseId || !payment.acceptedAt) return;
      lost = true;
      return yield* new JazzError({ operation: "serializableTransaction", cause: "lost" });
    });
    const database: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(Effect.tap(() => loseCompletionVerdict)),
    };
    const notices: string[] = [];
    const billing = yield* createSynza({
      storage: { type: "host", load: () => ({ jazz, app }) },
      plans,
      on: {
        "*": ({ event }) => {
          notices.push(event.name);
        },
      },
      provider: {
        ...provider,
        connect: (_, tables, catalog) => provider.connect(database, tables, catalog),
      },
    });
    const send = () =>
      billing.handler(
        signedRequest(eventId, "checkout.session.completed", { event: { data: { object } } }),
      );
    const before = shop.requests;
    const response = yield* send();
    assert.isTrue(lost);
    assert.strictEqual(response.status, 503);
    assert.deepInclude(yield* Effect.promise(() => response.json()), { code: "OUTCOME_UNKNOWN" });
    const accepted = yield* purchases;
    const bindings = yield* db.all(app.synza_stripe_purchase);
    assert.lengthOf(bindings, 1);
    assert.deepInclude(bindings[0], {
      purchaseId,
      stripeCheckoutSessionId: shop.session.id,
      stripePaymentIntentId: shop.intent.id,
    });
    const completed = yield* receipts;
    assert.lengthOf(completed, 1);
    assert.deepInclude(completed[0], {
      status: "processed",
      attemptCount: 1,
      lastFailureCode: null,
    });
    const events = yield* activity;
    assert.lengthOf(events, 1);
    assert.strictEqual(events[0].purchaseId, purchaseId);
    assert.deepStrictEqual(yield* spend, { success: true, consumed: 30n });
    assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
    const grants = yield* db.all(app.synza_entitlement);
    assert.lengthOf(grants, 1);
    assert.strictEqual(grants[0].purchaseId, purchaseId);
    assert.strictEqual((yield* send()).status, 204);
    assert.deepStrictEqual(yield* purchases, accepted);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_purchase), bindings);
    assert.deepStrictEqual(yield* receipts, completed);
    assert.deepStrictEqual(yield* activity, events);
    assert.isEmpty(
      yield* db.all(app.synza_activity_log.where({ kind: "webhook.processing_failed" })),
    );
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
    assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
    assert.isEmpty(notices);
    assert.strictEqual(shop.requests, before);
  }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect("interruption during a provider read permits immediate redelivery", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, receipts, activity } = yield* store();
    yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const read = yield* Deferred.make<(response: Response) => void>();
    shop.intentResponse = () =>
      new Promise<Response>((resolve) => {
        Deferred.doneUnsafe(read, Effect.succeed(resolve));
      });
    const send = () =>
      deliver("evt_stopped", undefined, {
        event: { data: { object: { id: shop.intent.id, object: "payment_intent" } } },
      });
    const worker = yield* Effect.forkChild(send());
    const release = yield* Deferred.await(read);
    yield* Fiber.interrupt(worker);
    release(Response.json(shop.intent));
    assert.isEmpty(yield* receipts);
    shop.intentResponse = () => Response.json(shop.intent);
    yield* send();
    assert.lengthOf(yield* activity, 1);
    assert.deepInclude((yield* receipts)[0], { status: "processed", lastFailureCode: null });
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("overlapping deliveries on one authority commit one receipt, grant and activity", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { purchase, shop, deliver, receipts, access, activity } = yield* store(
      undefined,
      2,
      left,
    );
    yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    let competed = false;
    const database: JazzDb = {
      ...left,
      serializableTransaction: (body) =>
        left.serializableTransaction((tx) =>
          body({
            ...tx,
            insert: (table, values) =>
              tx.insert(table, values).pipe(
                Effect.tap(() => {
                  if (competed || !Object.is(table, app.synza_entitlement)) return Effect.void;
                  competed = true;
                  return Effect.gen(function* () {
                    yield* deliver("evt_same", undefined, { database: right });
                    assert.deepStrictEqual(
                      yield* report(
                        { db: right, tables: app, plans: [] },
                        { ...usage, amount: 30 },
                      ),
                      { success: true, consumed: 30n },
                    );
                  }).pipe(Effect.orDie);
                }),
              ),
          }),
        ),
    };
    yield* deliver("evt_same", undefined, { database });
    assert.isTrue(competed);
    const completed = yield* receipts;
    assert.lengthOf(completed, 1);
    assert.strictEqual(completed[0].status, "processed");
    assert.strictEqual(completed[0].attemptCount, 1);
    assert.lengthOf(yield* left.all(app.synza_entitlement), 1);
    assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
    assert.lengthOf(yield* activity, 1);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[webhookProcessing#Processing protocol#Receipt transitions]]
it.effect.each(["success", "failure"])("a late read %s cannot change accepted completion", (late) =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, receipts, access, activity } = yield* store();
    yield* purchase(buy);
    shop.intent.status = "succeeded";
    shop.intent.amount_received = 200;
    const gate = yield* Deferred.make<(response: Response) => void>();
    shop.intentResponse = () =>
      new Promise<Response>((resolve) => {
        Deferred.doneUnsafe(gate, Effect.succeed(resolve));
      });
    const retry = () =>
      deliver("evt_race", undefined, {
        event: { data: { object: { object: "payment_intent", id: shop.intent.id } } },
      });
    const first = yield* Effect.forkChild(Effect.result(retry()));
    const release = yield* Deferred.await(gate);
    assert.isEmpty(yield* receipts);
    shop.intentResponse = () => Response.json(shop.intent);
    yield* retry();
    const completed = yield* receipts;
    assert.lengthOf(completed, 1);
    assert.deepInclude(completed[0], { status: "processed", lastFailureCode: null });
    release(Response.json(late === "success" ? shop.intent : { ...shop.intent, id: "pi_wrong" }));
    const result = yield* Fiber.join(first);
    if (late === "failure") {
      assert.ok(result._tag === "Failure");
      assert.strictEqual(result.failure._tag, "InvalidStripeResponse");
    } else assert.ok(result._tag === "Success");
    assert.deepStrictEqual(yield* receipts, completed);
    assert.isNotNull(completed[0].processedAt);
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
    const events = yield* activity;
    assert.lengthOf(events, 1);
  }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect(
  "a retained Intent settles without metadata or discovery and rejects conflicting references",
  () =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, activity, receipts } = yield* store();
      yield* purchase(buy);
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const before = shop.requests;
      const object = {
        ...shop.intent,
        metadata: { synza_purchase_id: "018c9575-bec4-7382-b79c-8f17102dfe48" },
      };
      const conflict = yield* Effect.flip(
        deliver("evt_wrong", undefined, { event: { data: { object } } }),
      );
      assert.strictEqual(conflict._tag, "PaymentReferenceConflict");
      assert.isEmpty(yield* activity);
      assert.deepInclude((yield* receipts)[0], { lastFailureCode: "ATTRIBUTION" });
      Object.assign(shop.intent, { metadata: {} });
      yield* deliver("evt_bound");
      assert.lengthOf(yield* activity, 1);
      assert.strictEqual(shop.requests, before);
    }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each([0, 199])(
  "checks a processing Intent with signed amount_received %i against settlement",
  (amount_received) =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, activity, access } = yield* store();
      yield* purchase(buy);
      const object = { ...shop.intent, status: "processing", amount_received };
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const before = shop.requests;
      const result = yield* Effect.result(
        deliver("evt_progress", undefined, { event: { data: { object } } }),
      );
      assert.strictEqual(shop.requests - before, 1);
      if (amount_received === 0) {
        assert.strictEqual(result._tag, "Success");
        assert.lengthOf(yield* activity, 1);
        assert.isTrue((yield* access).allowed);
      } else {
        assert.ok(result._tag === "Failure");
        assert.strictEqual(result.failure._tag, "InvalidStripeResponse");
        assert.isEmpty(yield* activity);
        assert.isFalse((yield* access).allowed);
      }
    }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect("retrieval cannot erase contradictory signed ownership or settlement evidence", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, activity, access } = yield* store();
    yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    for (const fields of [
      { customer: "cus_wrong" },
      { amount_received: 199 },
      { metadata: { synza_purchase_id: "other" } },
    ]) {
      const object = {
        id: shop.intent.id,
        object: "payment_intent",
        status: "succeeded",
        ...fields,
      };
      const error = yield* Effect.flip(
        deliver("evt_partial", undefined, { event: { data: { object } } }),
      );
      assert.strictEqual(error._tag, "InvalidStripeResponse");
    }
    assert.isEmpty(yield* activity);
    assert.isFalse((yield* access).allowed);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each(["paid", "unpaid"])(
  "an expanded processing Intent uses current %s Session evidence",
  (payment_status) =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, receipts, access, activity } = yield* store();
      const { purchaseId } = yield* purchase(checkout);
      Object.assign(shop.session, {
        status: "complete",
        payment_status,
        payment_intent: shop.intent.id,
      });
      const object = {
        ...shop.session,
        payment_status: "unpaid",
        payment_intent: {
          ...shop.intent,
          status: "processing",
          metadata: { synza_purchase_id: purchaseId },
        },
      };
      const before = shop.requests;
      yield* deliver("evt_processing", "checkout.session.completed", {
        event: { data: { object } },
      });
      assert.strictEqual(shop.requests - before, payment_status === "paid" ? 2 : 1);
      // @lat: [[webhookProcessing#Operator diagnostics]]
      const [receipt] = yield* receipts;
      assert.deepInclude(receipt, { status: "processed", lastFailureCode: null });
      assert.deepStrictEqual(receipt.payload, {
        mode: "payment",
        status: "complete",
        payment_status: "unpaid",
        amount_total: 200,
        payment_intent: shop.intent.id,
      });
      assert.lengthOf(yield* activity, payment_status === "paid" ? 1 : 0);
      assert.strictEqual((yield* access).allowed, payment_status === "paid");
    }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each([
  { status: "canceled", amount_received: 0, accepted: false },
  { status: "succeeded", amount_received: 100, accepted: false },
  { status: "succeeded", amount_received: 200, accepted: true },
])(
  "a refreshed paid Session checks the signed $status Intent with $amount_received received",
  ({ status, amount_received, accepted }) =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, receipts, access, activity, history, db } = yield* store();
      const { purchaseId } = yield* purchase(checkout);
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: shop.intent.id,
      });
      const object = {
        ...shop.session,
        payment_status: "unpaid",
        payment_intent: {
          ...shop.intent,
          status,
          amount_received,
          metadata: { synza_purchase_id: purchaseId },
        },
      };
      const send = () =>
        deliver("evt_terminal", "checkout.session.completed", { event: { data: { object } } });
      const before = shop.requests;
      // @lat: [[webhookProcessing#Receipt and effect acceptance]]
      if (accepted) {
        yield* send();
        assert.strictEqual(shop.requests - before, 2);
        yield* send();
        assert.strictEqual(shop.requests - before, 2);
        assert.deepInclude((yield* receipts)[0], {
          status: "processed",
          attemptCount: 1,
          lastFailureCode: null,
        });
      } else {
        for (const attemptCount of [1, 2]) {
          const result = yield* Effect.result(send());
          assert.ok(result._tag === "Failure");
          assert.strictEqual(result.failure._tag, "InvalidStripeResponse");
          assert.strictEqual(shop.requests - before, attemptCount);
          assert.deepInclude((yield* receipts)[0], {
            status: "failed",
            attemptCount,
            lastFailureCode: "INVALID_EVIDENCE",
          });
        }
      }
      assert.lengthOf(shop.payments, 1);
      assert.strictEqual((yield* access).allowed, accepted);
      assert.lengthOf(yield* db.all(app.synza_entitlement.where({ purchaseId })), accepted ? 1 : 0);
      assert.lengthOf(yield* activity, accepted ? 1 : 0);
      assert.strictEqual((yield* history).total, accepted ? 1 : 0);
    }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each(["line items", "expanded Intent"])(
  "Session retrieval cannot replace conflicting signed %s",
  (field) =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, receipts, access, activity } = yield* store();
      yield* purchase(checkout);
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: shop.intent.id,
      });
      const object = {
        ...shop.session,
        amount_total: undefined,
        ...(field === "line items"
          ? { line_items: { ...shop.items, data: [{ ...shop.items.data[0], quantity: 2 }] } }
          : {
              payment_intent: {
                ...shop.intent,
                status: "succeeded",
                amount_received: 200,
                metadata: {},
                customer: "cus_other",
              },
            }),
      };
      const result = yield* Effect.result(
        deliver("evt_partial_items", "checkout.session.completed", { event: { data: { object } } }),
      );
      assert.strictEqual(result._tag, "Failure");
      assert.deepInclude((yield* receipts)[0], {
        status: "failed",
        lastFailureCode: "INVALID_EVIDENCE",
      });
      assert.isEmpty(yield* activity);
      assert.isFalse((yield* access).allowed);
    }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each(["full", "missing items"])(
  "a retained Session settles with only the required reads: %s",
  (snapshot) =>
    Effect.gen(function* () {
      const { purchase, getPurchase, shop, deliver, activity, access } = yield* store();
      const { purchaseId } = yield* purchase(checkout);
      const key = { ...buyer, purchaseId };
      assert.isNull((yield* getPurchase(key))?.acceptedAt);
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: shop.intent.id,
        client_reference_id: null,
      });
      shop.failIntentRead = true;
      if (snapshot === "full") {
        Object.assign(shop.session, { line_items: shop.items });
        shop.failCheckoutRead = true;
      }
      const before = shop.requests;
      yield* deliver(
        "evt_linked",
        snapshot === "full"
          ? "checkout.session.async_payment_succeeded"
          : "checkout.session.completed",
      );
      assert.strictEqual(shop.requests - before, snapshot === "full" ? 0 : 1);
      assert.isOk((yield* getPurchase(key))?.acceptedAt);
      assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
      assert.lengthOf(yield* activity, 1);
    }),
);

// @lat: [[webhook#Duplicates, ordering, and retries]]
it.effect(
  "a verified invoice cancellation resolves a previous unavailable read without a Purchase",
  () =>
    Effect.gen(function* () {
      const { shop, deliver, receipts, activity } = yield* store();
      const send = () =>
        deliver("evt_invoice", "payment_intent.canceled", {
          event: { data: { object: { id: shop.intent.id, object: "payment_intent" } } },
        });
      shop.intentResponse = () =>
        Response.json(
          { error: { type: "invalid_request_error", message: "private" } },
          { status: 400 },
        );
      const failure = yield* Effect.flip(send());
      assert.strictEqual(failure._tag, "StripeReadFailed");
      const [failed] = yield* receipts;
      assert.deepInclude(failed, {
        stripeEventId: "evt_invoice",
        eventType: "payment_intent.canceled",
        stripeResourceId: shop.intent.id,
        status: "failed",
        lastFailureCode: "PROVIDER_READ",
      });
      assert.instanceOf(failed.failedAt, Date);
      shop.intentResponse = () =>
        Response.json({
          ...shop.intent,
          status: "canceled",
          metadata: {},
          cancellation_reason: "void_invoice",
        });
      yield* send();
      const resolved = yield* receipts;
      assert.lengthOf(resolved, 1);
      assert.deepInclude(resolved[0], {
        status: "processed",
        payload: {},
        attemptCount: 2,
        failedAt: null,
        lastFailureCode: null,
      });
      const before = shop.requests;
      yield* send();
      assert.strictEqual(shop.requests, before);
      assert.isEmpty(yield* activity);
    }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["succeeded", "payment_failed"])(
  "recognizes an Invoice-generated Intent: %s",
  (outcome) =>
    Effect.gen(function* () {
      const { shop, deliver, receipts, activity, history } = yield* store();
      Object.assign(shop.intent, {
        metadata: {},
        status: outcome === "succeeded" ? outcome : "requires_payment_method",
      });
      shop.sessions.data = [];
      const payment = {
        object: "invoice_payment",
        id: "inpay_one",
        invoice: "in_one",
        currency: "usd",
        is_default: true,
        payment: { type: "payment_intent", payment_intent: shop.intent.id },
      };
      shop.invoicePayments.push(payment);
      const send = () => deliver("evt_invoice", `payment_intent.${outcome}`);
      yield* send();
      const requests = shop.requests;
      yield* send();
      assert.strictEqual(shop.requests, requests);
      assert.deepStrictEqual(shop.invoiceLookups, [shop.intent.id]);
      assert.deepInclude((yield* receipts)[0], { status: "processed" });
      assert.strictEqual((yield* history).total, 0);
      assert.isEmpty(yield* activity);
    }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect("an attached or mismatched InvoicePayment does not establish Intent origin", () =>
  Effect.gen(function* () {
    const { shop, deliver, receipts, activity } = yield* store();
    Object.assign(shop.intent, { metadata: {}, status: "succeeded", amount_received: 200 });
    shop.sessions.data = [];
    for (const isDefault of [false, true]) {
      shop.invoicePayments[0] = {
        object: "invoice_payment",
        id: "inpay_one",
        invoice: "in_one",
        currency: "usd",
        is_default: isDefault,
        payment: {
          type: "payment_intent",
          payment_intent: isDefault ? "pi_other" : shop.intent.id,
        },
      };
      yield* Effect.flip(deliver(`evt_unresolved_${isDefault}`));
    }
    assert.deepStrictEqual(
      (yield* receipts).map((row) => row.status),
      ["failed", "failed"],
    );
    assert.isEmpty(yield* activity);
  }),
);

// @lat: [[webhook#Duplicates, ordering, and retries]]
it.effect("missing payment references alone do not prove irrelevance", () =>
  Effect.gen(function* () {
    const { shop, deliver, receipts, activity } = yield* store();
    Object.assign(shop.intent, { metadata: {}, status: "succeeded", amount_received: 200 });
    shop.sessions.data = [];
    const failure = yield* Effect.flip(deliver("evt_unresolved"));
    assert.strictEqual(failure._tag, "PaymentReferenceConflict");
    assert.deepInclude((yield* receipts)[0], { status: "failed", lastFailureCode: "ATTRIBUTION" });
    assert.isEmpty(yield* activity);
  }),
);

const rejectedCompletion = Effect.fnUntraced(function* (recordingError?: JazzError) {
  const fixture = yield* store();
  const { purchase, shop, db } = fixture;
  yield* purchase(buy);
  shop.intent.status = "succeeded";
  shop.intent.amount_received = 200;
  const rejection = new JazzError({ operation: "insert", cause: "receipt write rejected" });
  const database: JazzDb = {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        body({
          ...tx,
          insert: (table, changes) => {
            if (
              Object.is(table, app.synza_stripe_webhook_event) &&
              Predicate.hasProperty(changes, "status")
            ) {
              if (changes.status === "failed" && recordingError) return Effect.fail(recordingError);
              if (changes.status === "processed") return Effect.fail(rejection);
            }
            return tx.insert(table, changes);
          },
        }),
      ),
  };
  const exit = yield* Effect.exit(fixture.deliver("evt_retry", undefined, { database }));
  if (Exit.isSuccess(exit)) return assert.fail("Expected receipt rejection");
  const errors = exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
  return { ...fixture, rejection, errors };
});

// @lat: [[webhookProcessing#Operator diagnostics]]
it.effect("only persisted outcomes count and recovery preserves the first signed facts", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, receipts, access } = yield* store();
    const { purchaseId } = yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const before = shop.requests;
    const send = (amount_received: number) =>
      deliver("evt_diagnosis", undefined, {
        event: {
          data: {
            object: {
              ...shop.intent,
              amount_received,
              description: "private",
              metadata: { synza_purchase_id: purchaseId, other: "private" },
            },
          },
        },
      });
    yield* Effect.flip(send(19));
    const [first] = yield* receipts;
    assert.instanceOf(first.firstObservedAt, Date);
    assert.deepInclude(first, {
      attemptCount: 1,
      status: "failed",
      lastFailureCode: "INVALID_EVIDENCE",
    });
    assert.deepStrictEqual(first.payload, {
      status: "succeeded",
      amount: 200,
      amount_received: 19,
      currency: "usd",
      purchaseId,
    });
    yield* TestClock.adjust(1000);
    yield* Effect.flip(send(20));
    const [second] = yield* receipts;
    assert.deepInclude(second, {
      attemptCount: 2,
      firstObservedAt: first.firstObservedAt,
      payload: first.payload,
    });
    assert.isAbove(Number(second.failedAt), Number(first.failedAt));
    yield* TestClock.adjust(1000);
    yield* send(200);
    const [done] = yield* receipts;
    assert.deepInclude(done, {
      attemptCount: 3,
      firstObservedAt: first.firstObservedAt,
      payload: first.payload,
      status: "processed",
      failedAt: null,
      lastFailureCode: null,
    });
    assert.isAbove(Number(done.processedAt), Number(second.failedAt));
    yield* send(200);
    assert.deepStrictEqual(yield* receipts, [done]);
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.strictEqual(shop.requests, before);
  }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect("a rejected failure write preserves both receipt errors", () =>
  Effect.gen(function* () {
    const recordingError = new JazzError({ operation: "update", cause: "failure write rejected" });
    const { errors, rejection, receipts } = yield* rejectedCompletion(recordingError);
    deepStrictEqual(errors, [rejection, recordingError]);
    assert.isEmpty(yield* receipts);
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("a rejected completion rolls back purchase writes and permits redelivery", () =>
  Effect.gen(function* () {
    const { deliver, receipts, access, activity, history, db, errors, rejection } =
      yield* rejectedCompletion();
    assert.strictEqual(errors[0], rejection);
    const failed = yield* receipts;
    assert.lengthOf(failed, 1);
    assert.deepInclude(failed[0], {
      status: "failed",
      attemptCount: 1,
      lastFailureCode: "LOCAL_ACCEPTANCE",
      processedAt: null,
    });
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    const rolledBack = yield* activity;
    assert.isEmpty(rolledBack);
    const page = yield* history;
    assert.strictEqual(page.total, 0);
    const failures = db.all(app.synza_activity_log.where({ kind: "webhook.processing_failed" }));
    const recorded = yield* failures;
    assert.isEmpty(recorded);
    assert.isNotNull(failed[0].failedAt);
    yield* deliver("evt_retry");
    const completed = yield* receipts;
    assert.lengthOf(completed, 1);
    assert.deepInclude(completed[0], {
      id: failed[0].id,
      status: "processed",
      attemptCount: 2,
      failedAt: null,
      lastFailureCode: null,
    });
    yield* deliver("evt_retry");
    const replayed = yield* receipts;
    assert.deepStrictEqual(replayed, completed);
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
    const events = yield* activity;
    assert.lengthOf(events, 1);
    const retained = yield* failures;
    assert.deepStrictEqual(retained, recorded);
  }),
);

// @lat: [[purchase#Accept payment]]
it.effect.each(["processing", "succeeded"])(
  "a late %s command respects webhook acceptance",
  (status) =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, access, spend, activity } = yield* store();
      const { purchaseId } = yield* purchase({ ...buy, requestId: "pack" });
      const gate = yield* Deferred.make<(response: Response) => void>();
      shop.intentResponse = () =>
        new Promise<Response>((resolve) => {
          Deferred.doneUnsafe(gate, Effect.succeed(resolve));
        });
      const command = yield* Effect.forkChild(purchase({ ...buy, requestId: "pack" }));
      const release = yield* Deferred.await(gate);
      const late = Response.json({
        ...shop.intent,
        status,
        amount_received: status === "succeeded" ? 200 : 0,
      });
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      shop.intentResponse = () => Response.json(shop.intent);
      yield* deliver("evt_competing");
      yield* spend;
      release(late);
      const result = yield* Fiber.join(command);
      assert.deepStrictEqual(result, { purchaseId, status: "accepted", paymentUrl: null });
      const { balance } = yield* access;
      assert.deepStrictEqual(balance, { remaining: 970n });
      const events = yield* activity;
      assert.lengthOf(events, 1);
      assert.lengthOf(shop.payments, 1);
    }),
);

// Preparation commits before Stripe dispatch. Compete only on the first payment write.
function beforePaymentCommit(
  db: JazzDb,
  shop: ReturnType<typeof stripeShop>["shop"],
  compete: Effect.Effect<void, unknown>,
): JazzDb {
  const gated = beforeFirstCommit(db, compete);
  return {
    ...db,
    serializableTransaction: (body) =>
      (shop.payments.length ? gated : db).serializableTransaction(body),
  };
}

// @lat: [[purchase#Accept payment]]
it.effect.each(["direct", "hosted"] as const)(
  "only one Purchase can claim the same %s payment across Jazz clients",
  (route) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { context, connect, shop, activity, access } = yield* store(undefined, 2, left);
      const input = route === "direct" ? buy : checkout;
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      // A Session without an Intent isolates the Session uniqueness check.
      Object.assign(shop.session, { status: "complete", payment_status: "paid" });
      const compete = Effect.gen(function* () {
        assert.isEmpty(yield* right.all(app.synza_stripe_purchase));
        const [pending] = yield* right.all(app.synza_purchase);
        assert.deepInclude(pending, { route, requestId: "first", acceptedAt: null });
        const winner = yield* purchase(context(right, connect()), {
          ...input,
          requestId: "second",
        });
        assert.strictEqual(winner.status, "accepted");
        assert.notStrictEqual(winner.purchaseId, pending.id);
      });
      const failure = yield* Effect.flip(
        purchase(context(beforePaymentCommit(left, shop, compete)), {
          ...input,
          requestId: "first",
        }),
      );
      if (failure._tag !== "PurchaseContinuationFailed") return assert.fail("Expected conflict");
      assert.deepInclude(Redacted.value(failure.cause), {
        _tag: "PaymentReferenceConflict",
        reason: "Conflicting",
      });
      const rows = yield* left.all(app.synza_purchase.orderBy("requestId"));
      assert.lengthOf(rows, 2);
      assert.deepInclude(rows[0], { id: failure.purchaseId, requestId: "first", acceptedAt: null });
      assert.isNotNull(rows[1].acceptedAt);
      const links = yield* left.all(app.synza_stripe_purchase);
      assert.lengthOf(links, 1);
      assert.deepInclude(links[0], {
        purchaseId: rows[1].id,
        stripePaymentIntentId: route === "direct" ? shop.intent.id : null,
        stripeCheckoutSessionId: route === "hosted" ? shop.session.id : null,
      });
      const grants = yield* left.all(app.synza_entitlement);
      assert.deepStrictEqual(
        grants.map((grant) => grant.purchaseId),
        [rows[1].id],
      );
      assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
      assert.lengthOf(yield* activity, 1);
      assert.lengthOf(shop.payments, 2);
    }),
);

// @lat: [[purchase#Accept payment]]
it.effect("two Jazz clients cannot bind different Intents to one Purchase", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { context, shop, deliver, activity, access } = yield* store(undefined, 2, left);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const compete = Effect.gen(function* () {
      assert.isEmpty(yield* right.all(app.synza_stripe_purchase));
      const object = { ...shop.intent, id: "pi_competing" };
      yield* deliver("evt_other_intent", "payment_intent.succeeded", {
        database: right,
        event: { data: { object } },
      });
    });
    const failure = yield* Effect.flip(
      purchase(context(beforePaymentCommit(left, shop, compete)), buy),
    );
    assert.deepInclude(failure, { _tag: "PaymentReferenceConflict", reason: "Conflicting" });
    const [row] = yield* left.all(app.synza_purchase);
    assert.isNotNull(row.acceptedAt);
    const bindings = yield* left.all(app.synza_stripe_purchase);
    assert.lengthOf(bindings, 1);
    assert.deepInclude(bindings[0], {
      purchaseId: row.id,
      stripePaymentIntentId: "pi_competing",
      stripeCheckoutSessionId: null,
    });
    assert.lengthOf(yield* left.all(app.synza_entitlement), 1);
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(yield* activity, 1);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[purchase#Payment interaction]]
it.effect.each(["payment_intent.succeeded", "checkout.session.completed"])(
  "an unavailable reservation rejects %s",
  (type) =>
    Effect.gen(function* () {
      const { db, purchase, shop, deliver, receipts, activity, access } = yield* store();
      shop.preference = () => customerWithDefault("cus_buyer", null);
      const input = { ...buy, interaction: "unattended", requestId: "refused" } as const;
      const refusal = yield* Effect.flip(purchase(input));
      const reservations = yield* db.all(app.synza_purchase);
      assert.lengthOf(reservations, 1);
      const { id } = reservations[0];
      assert.deepInclude(refusal, { _tag: "PaymentRequired", purchaseId: id });
      assert.deepInclude(reservations[0], { route: "unavailable", acceptedAt: null });
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      shop.intent.metadata.synza_purchase_id = id;
      Object.assign(shop.session, {
        client_reference_id: id,
        status: "complete",
        payment_status: "paid",
        line_items: shop.items,
      });
      shop.sessions.data = [];
      const failure = yield* Effect.flip(deliver("evt_refused", type));
      assert.strictEqual(failure._tag, "PaymentReferenceConflict");
      assert.deepInclude((yield* receipts)[0], {
        status: "failed",
        lastFailureCode: "ATTRIBUTION",
      });
      assert.deepStrictEqual(yield* db.all(app.synza_purchase), reservations);
      assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.isEmpty(yield* activity);
      assert.isFalse((yield* access).allowed);
      assert.isEmpty(shop.payments);
    }),
);

// @lat: [[entitlement#Grant allocations]]
it.effect.each(["direct", "hosted"] as const)(
  "a competing %s webhook accepts every Feature once before command settlement commits",
  (route) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const seats = feature({ id: "seats", kind: "metered", unit: "seat" });
      const { context, shop, deliver, activity, access } = yield* store(
        [credits({ limit: 1000 }), seats({ limit: 2 })],
        2,
        left,
      );
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const type = route === "direct" ? "payment_intent.succeeded" : "checkout.session.completed";
      if (route === "hosted")
        Object.assign(shop.session, {
          status: "complete",
          payment_status: "paid",
          payment_intent: shop.intent.id,
          line_items: shop.items,
        });
      let grantsAfterSpend: readonly SynzaEntitlement[] | undefined;
      const compete = Effect.gen(function* () {
        const [row] = yield* right.all(app.synza_purchase);
        assert.deepInclude(row, { route, acceptedAt: null });
        assert.isEmpty(yield* right.all(app.synza_stripe_purchase));
        yield* deliver("evt_competing", type, { database: right });
        const links = yield* right.all(app.synza_stripe_purchase);
        assert.lengthOf(links, 1);
        assert.deepInclude(links[0], {
          purchaseId: row.id,
          stripePaymentIntentId: shop.intent.id,
          stripeCheckoutSessionId: route === "hosted" ? shop.session.id : null,
        });
        const spent = yield* report(
          { db: right, tables: app, plans: [] },
          { ...usage, amount: 30 },
        );
        assert.deepStrictEqual(spent, { success: true, consumed: 30n });
        grantsAfterSpend = yield* right.all(app.synza_entitlement.orderBy("id"));
      });
      const command = context(beforePaymentCommit(left, shop, compete));
      const result = yield* purchase(command, route === "direct" ? buy : checkout);
      assert.strictEqual(result.status, "accepted");
      yield* deliver("evt_again", type);
      assert.lengthOf(yield* left.all(app.synza_stripe_purchase), 1);
      const grants = yield* left.all(
        app.synza_entitlement.orderBy("id").include({ feature: true }),
      );
      assert.deepStrictEqual(
        grants.map(({ feature: _feature, ...grant }) => grant),
        grantsAfterSpend,
      );
      assert.sameDeepMembers(
        grants.map(({ purchaseId, feature, balance, limit }) => ({
          purchaseId,
          featureId: feature?.featureId,
          balance,
          limit,
        })),
        [
          { purchaseId: result.purchaseId, featureId: "credits", limit: 1000n, balance: 970n },
          { purchaseId: result.purchaseId, featureId: "seats", limit: 2n, balance: 2n },
        ],
      );
      assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
      assert.lengthOf(yield* activity, 1);
      assert.lengthOf(shop.payments, 1);
    }),
);

// @lat: [[storage#Billing state]]
// @lat: [[purchase#Accept payment]]
it.effect("preserves a spent Purchase and its original terms across SQLite reopening", () =>
  Effect.gen(function* () {
    const path = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "synza-purchase-"))),
      (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
    );
    const { shop, connect } = stripeShop();
    const open = (limit: number) =>
      createSynza({
        storage: { type: "sqlite", path },
        plans: [
          free,
          plan({ id: "pack", prices: [{ amount: 2 }], includes: [credits({ limit })] }),
        ],
        provider: stripeProvider({
          client: connect(),
          account: "acct_shop",
          livemode: false,
          webhookSecret: "whsec_shop",
        }),
      });
    const billing = yield* open(1000);
    yield* billing.syncCatalog();
    const customer = { id: buyer.customerId };
    yield* billing.upsertCustomer(customer);
    yield* billing.upsertCustomer({ ...customer, name: "Updated" });
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const { purchaseId } = yield* billing.purchase(buy);
    const key = { ...buyer, purchaseId };
    const original = yield* billing.getPurchase(key);
    assert.deepInclude(original, {
      amount: 200n,
      includes: [{ featureId: "credits", limit: 1000n }],
    });
    assert.instanceOf(original?.acceptedAt, Date);
    // Spend the Free allowance and part of the purchased grant.
    assert.deepStrictEqual(yield* billing.report({ ...usage, amount: 40 }), {
      success: true,
      consumed: 40n,
    });
    yield* billing.close();

    const reopened = yield* open(2000);
    const profile = yield* reopened.getCustomer(customer);
    assert.strictEqual(profile?.name, "Updated");
    assert.deepStrictEqual(
      profile?.subscriptions.map((row) => row.planId),
      ["free"],
    );
    assert.deepStrictEqual(yield* reopened.getPurchase(key), original);
    assert.deepStrictEqual((yield* reopened.check(usage)).balance, { remaining: 970n });
    assert.strictEqual((yield* reopened.purchase(key)).status, "accepted");
    assert.deepStrictEqual((yield* reopened.check(usage)).balance, { remaining: 970n });
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[storage#Jazz transaction acceptance]]
// @lat: [[purchase#Accept payment]]
it.effect(
  "interrupting settlement confirmation cannot replay a grant spent by a competing Report",
  () =>
    Effect.gen(function* () {
      const {
        db,
        context,
        shop,
        activity,
        access,
        spend,
        purchase: resume,
        calls,
      } = yield* observedStore();
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const submitted = yield* Deferred.make<string>();
      const delayed = context({
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                const [row] = yield* db.all(app.synza_purchase);
                if (!row?.acceptedAt) return;
                yield* Deferred.succeed(submitted, row.id);
                return yield* Effect.never;
              }),
            ),
          ),
      });
      const worker = yield* Effect.forkChild(purchase(delayed, buy));
      const purchaseId = yield* Deferred.await(submitted);
      assert.isEmpty(calls);
      assert.deepStrictEqual(yield* spend, { success: true, consumed: 30n });
      const grants = db.all(app.synza_entitlement.where({ purchaseId }));
      const spent = yield* grants;
      assert.lengthOf(spent, 1);
      yield* Fiber.interrupt(worker);
      const exit = yield* Fiber.await(worker);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.deepInclude(yield* resume({ ...buyer, purchaseId }), {
        purchaseId,
        status: "accepted",
      });
      assert.deepStrictEqual(yield* grants, spent);
      assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
      assert.lengthOf(yield* activity, 1);
      assert.lengthOf(shop.payments, 1);
      assert.isEmpty(calls);
    }),
);

// @lat: [[purchase#Accept payment]]
it.effect("a lost settlement verdict cannot refill the grant on continuation", () =>
  Effect.gen(function* () {
    const {
      db,
      context,
      shop,
      activity,
      access,
      spend,
      purchase: resume,
      calls,
    } = yield* observedStore();
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const lost = context({
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(
            Effect.tap(() =>
              shop.payments.length
                ? Effect.fail(
                    new JazzError({ operation: "serializableTransaction", cause: "lost" }),
                  )
                : Effect.void,
            ),
          ),
    });
    const failure = yield* Effect.flip(purchase(lost, buy));
    if (failure._tag !== "PurchaseOutcomeUnknown" || failure.stage !== "acceptance")
      return assert.fail("Expected uncertain settlement");
    assert.deepStrictEqual(yield* spend, { success: true, consumed: 30n });
    const grants = db.all(app.synza_entitlement.where({ purchaseId: failure.purchaseId }));
    const spent = yield* grants;
    assert.lengthOf(spent, 1);
    const replay = yield* resume({ ...buyer, purchaseId: failure.purchaseId });
    assert.strictEqual(replay.purchaseId, failure.purchaseId);
    assert.isEmpty(calls);
    assert.deepStrictEqual(yield* grants, spent);
    assert.strictEqual(replay.status, "accepted");
    assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
    assert.lengthOf(yield* activity, 1);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[purchase#Purchase scenarios]]
it.effect("duplicate deliveries and command replay never refill spent credits", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, access, spend, activity } = yield* store();
    const { purchaseId } = yield* purchase(buy);
    shop.intent.status = "succeeded";
    // @lat: [[stripe#Verification by operation#Purchase payments]]
    shop.intent.amount_received = 199;
    const mismatch = yield* Effect.flip(deliver("evt_paid"));
    assert.strictEqual(mismatch._tag, "PaymentMismatch");
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    const beforeAcceptance = yield* activity;
    assert.isEmpty(beforeAcceptance);
    shop.intent.amount_received = 200;
    yield* deliver("evt_paid");
    yield* spend;
    // @lat: [[webhookProcessing#Receipt and effect acceptance]]
    const before = shop.requests;
    yield* deliver("evt_paid");
    assert.strictEqual(shop.requests, before);
    yield* deliver("evt_again");
    const replay = yield* purchase({ ...buyer, purchaseId });
    assert.strictEqual(replay.status, "accepted");
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 970n });
    const events = yield* activity;
    assert.lengthOf(events, 1);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[purchase#Accept payment]]
it.effect("late settlement cannot grant access to a replacement Customer", () =>
  Effect.gen(function* () {
    const { db, connect, purchase, shop, addCustomer, deliver, access, activity } = yield* store();
    const { purchaseId } = yield* purchase(buy);
    yield* deleteCustomer(
      {
        db,
        tables: app,
        provider: { customer: customerProvider({ db, tables: app, stripe: connect() }) },
      },
      { id: buyer.customerId },
    );
    yield* addCustomer(buyer.customerId);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const failure = yield* Effect.flip(deliver("evt_late"));
    assert.deepInclude(failure, { _tag: "PaymentReferenceConflict", purchaseId });
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
  }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect("a lost preparation verdict identifies the purchase without dispatch", () =>
  Effect.gen(function* () {
    const { db, context, shop, access } = yield* store();
    const failure = yield* Effect.flip(
      purchase(
        context({
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction(body).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if ((yield* db.all(app.synza_purchase)).length)
                    return yield* new JazzError({
                      operation: "serializableTransaction",
                      cause: "lost",
                    });
                }),
              ),
            ),
        }),
        buy,
      ),
    );
    const rows = yield* db.all(app.synza_purchase);
    assert.lengthOf(rows, 1);
    assert.deepInclude(failure, {
      _tag: "PurchaseOutcomeUnknown",
      stage: "preparation",
      purchaseId: rows[0].id,
      ...buy,
    });
    assert.isEmpty(shop.payments);
    assert.strictEqual(rows[0].route, "direct");
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
    const { allowed } = yield* access;
    assert.isFalse(allowed);
  }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect(
  "creation needs no second Intent read; continuation recovers without another charge",
  () =>
    Effect.gen(function* () {
      const { purchase, shop, access } = yield* store();
      shop.failIntentRead = true;
      const { purchaseId, status } = yield* purchase(buy);
      assert.strictEqual(status, "pending");
      assert.strictEqual(purchaseId, shop.intent.metadata.synza_purchase_id);
      const failure = yield* Effect.flip(purchase({ ...buyer, purchaseId }));
      assert.strictEqual(failure._tag, "StripeReadFailed");
      assert.notInclude(JSON.stringify(failure), "Private read failure");
      const pendingAccess = yield* access;
      assert.isFalse(pendingAccess.allowed);

      shop.failIntentRead = false;
      shop.intent.status = "succeeded";
      shop.intent.amount_received = 200;
      const result = yield* purchase({ ...buyer, purchaseId });
      assert.deepInclude(result, { purchaseId, status: "accepted" });
      assert.lengthOf(shop.payments, 1);
      const settledAccess = yield* access;
      assert.isTrue(settledAccess.allowed);
    }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["direct", "hosted"] as const)("does not retain a blank %s payment ID", (route) =>
  Effect.gen(function* () {
    const { db, purchase, shop, access } = yield* store();
    const resource = route === "direct" ? shop.intent : shop.session;
    resource.id = " ";
    const failure = yield* Effect.flip(purchase(route === "direct" ? buy : checkout));
    if (failure._tag !== "PaymentDispatchUnknown")
      return assert.fail("Expected an uncertain dispatch");
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
    const [reservation] = yield* db.all(app.synza_purchase);
    assert.deepInclude(reservation, { id: failure.purchaseId, route });
    assert.lengthOf(shop.payments, 1);
    const { allowed } = yield* access;
    assert.isFalse(allowed);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each([
  { session: { customer: "cus_other" } },
  { session: { mode: "subscription" } },
  { session: { currency: "eur" } },
  { reference: "018c9575-bec4-7382-b79c-8f17102dfe48" },
  { quantity: 2 },
  { expanded: true, intent: { customer: "cus_other" } },
  { expanded: true, intent: { id: " ", customer: "cus_other" } },
  { expanded: true, intent: { id: " ", metadata: { synza_purchase_id: "different" } } },
  { intent: { id: " ", customer: "cus_other" } },
  { intent: { id: " ", metadata: { synza_purchase_id: "different" } } },
  { intent: { id: " ", currency: "eur" } },
  { intent: { id: " ", amount: 201 } },
  { intent: { id: " ", cancellation_reason: "void_invoice" } },
])("rejects a Checkout claim with contradictory evidence: %j", (claim) =>
  Effect.gen(function* () {
    const { db, purchase, shop, access, activity } = yield* store();
    shop.sessionReference = claim.reference;
    shop.items.data[0].quantity = claim.quantity ?? 1;
    Object.assign(shop.session, claim.session, {
      payment_intent: claim.expanded
        ? { ...shop.intent, metadata: {}, ...claim.intent }
        : (claim.intent ?? {}),
    });
    const failure = yield* Effect.flip(purchase(checkout));
    assert.strictEqual(failure._tag, "PaymentMismatch");
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
    assert.isNull((yield* db.all(app.synza_purchase))[0].acceptedAt);
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[boundaries#Failures and diagnostics]]
it.effect.each(["payment_intent", "JSON"])(
  "failed Session retention preserves the verification failure first: %s",
  (field) =>
    Effect.gen(function* () {
      const { db, context, shop, activity } = yield* store();
      if (field === "JSON") {
        shop.omitItems = true;
        shop.itemsResponse = () => new Response("{");
      } else Object.assign(shop.session, { payment_intent: {} });
      const rejection = new JazzWriteRejected({
        transactionId: "tx",
        code: "denied",
        reason: "denied",
      });
      const result = yield* Effect.exit(
        purchase(
          context({
            ...db,
            serializableTransaction: (body) =>
              db.serializableTransaction((tx) =>
                body(tx).pipe(
                  Effect.tap(() => (shop.payments.length ? Effect.fail(rejection) : Effect.void)),
                ),
              ),
          }),
          checkout,
        ),
      );
      if (Exit.isSuccess(result)) return assert.fail("Expected verification failure");
      const failures = result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error);
      assert.lengthOf(failures, 2);
      assert.deepInclude(failures[0], { _tag: "PaymentMismatch", field });
      const secondary = failures[1];
      if (secondary._tag !== "PurchaseContinuationFailed")
        return assert.fail("Expected retention failure");
      assert.strictEqual(Redacted.value(secondary.cause), rejection);
      assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
      assert.isEmpty(yield* activity);
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect(
  "a rejected Direct checkpoint preserves invalid interaction evidence and permits recovery",
  () =>
    Effect.gen(function* () {
      const { db, context, shop, activity, access, purchase: resume } = yield* store();
      Object.assign(shop.intent, { status: "requires_action", client_secret: 42 });
      const rejection = new JazzError({ operation: "insert", cause: "checkpoint rejected" });
      const result = yield* Effect.exit(
        purchase(
          context({
            ...db,
            serializableTransaction: (body) =>
              db.serializableTransaction((tx) =>
                body({
                  ...tx,
                  insert: (table, values) =>
                    Object.is(table, app.synza_stripe_purchase)
                      ? Effect.fail(rejection)
                      : tx.insert(table, values),
                }),
              ),
          }),
          buy,
        ),
      );
      if (Exit.isSuccess(result)) return assert.fail("Expected invalid interaction");
      const failures = result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error);
      const [row] = yield* db.all(app.synza_purchase);
      assert.lengthOf(failures, 2);
      assert.deepInclude(failures[0], {
        _tag: "PaymentMismatch",
        field: "client_secret",
        purchaseId: row.id,
      });
      const secondary = failures[1];
      if (secondary._tag !== "PurchaseContinuationFailed")
        return assert.fail("Expected checkpoint failure");
      assert.strictEqual(Redacted.value(secondary.cause), rejection);
      assert.isNull(row.acceptedAt);
      assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
      assert.isEmpty(yield* activity);
      assert.isFalse((yield* access).allowed);
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200, next_action: null });
      assert.deepInclude(yield* resume({ ...buyer, purchaseId: row.id }), {
        purchaseId: row.id,
        status: "accepted",
      });
      assert.lengthOf(shop.payments, 1);
      assert.lengthOf(yield* activity, 1);
      assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect.each([
  { field: "client_secret", value: 42 },
  { field: "next_action", value: {} },
])("retains the Direct Intent when authentication has an invalid $field", ({ field, value }) =>
  Effect.gen(function* () {
    const { db, purchase, shop, activity, access } = yield* store();
    Object.assign(shop.intent, { status: "requires_action", [field]: value });
    const failure = yield* Effect.flip(purchase(buy));
    assert.deepInclude(failure, { _tag: "PaymentMismatch", field });
    const [row] = yield* db.all(app.synza_purchase);
    assert.isNull(row.acceptedAt);
    assert.deepInclude((yield* db.all(app.synza_stripe_purchase))[0], {
      purchaseId: row.id,
      stripeCheckoutSessionId: null,
      stripePaymentIntentId: shop.intent.id,
    });
    assert.isEmpty(yield* activity);
    assert.isFalse((yield* access).allowed);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200, next_action: null });
    assert.strictEqual((yield* purchase({ ...buyer, purchaseId: row.id })).status, "accepted");
    assert.lengthOf(shop.payments, 1);
    assert.lengthOf(yield* activity, 1);
    assert.isEmpty(shop.sessionLookups);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each([
  { link: { id: " " } },
  { link: { id: 42 } },
  { link: { id: "pi_known" } },
  { link: { id: " ", metadata: {} } },
  { link: { id: 42, customer: "cus_buyer", currency: "usd", amount: 200 } },
  { link: { object: "payment_intent", id: null } },
  { link: { id: " " }, expanded: true },
  { link: { id: 42 }, expanded: true },
])("an incomplete Intent is not a second payment reference: %j", ({ link, expanded }) =>
  Effect.gen(function* () {
    const { db, purchase, shop, access, activity } = yield* store();
    Object.assign(shop.session, {
      payment_intent: expanded ? { ...shop.intent, metadata: {}, ...link } : link,
    });
    const failure = yield* Effect.flip(purchase(checkout));
    if (failure._tag !== "PaymentMismatch") return assert.fail("Expected a payment mismatch");
    const { purchaseId } = failure;
    assert.deepInclude(failure.cause, { _tag: "InvalidStripeResponse", field: "payment_intent" });
    const links = yield* db.all(app.synza_stripe_purchase.where({ purchaseId }));
    assert.deepInclude(links[0], {
      stripeCheckoutSessionId: shop.session.id,
      stripePaymentIntentId: null,
    });
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[purchase#Accept payment]]
it.effect(
  "a rejected acceptance leaves no partial grants and recovery does not repeat payment",
  () =>
    Effect.gen(function* () {
      const { db, context, connect, shop, access, activity } = yield* store();
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      const rejection = new JazzWriteRejected({
        transactionId: "tx",
        code: "denied",
        reason: "rejected",
      });
      const failure = yield* Effect.flip(
        purchase(
          context({
            ...db,
            serializableTransaction: (body) =>
              db.serializableTransaction((tx) =>
                body(tx).pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      const purchaseId = shop.intent.metadata.synza_purchase_id;
                      if (!purchaseId) return;
                      const [row] = yield* tx.all(app.synza_purchase.where({ id: purchaseId }));
                      if (row?.acceptedAt) return yield* rejection;
                    }),
                  ),
                ),
              ),
          }),
          buy,
        ),
      );
      if (failure._tag !== "PurchaseContinuationFailed") return assert.fail("Expected rejection");
      assert.strictEqual(Redacted.value(failure.cause), rejection);
      assert.notInclude(JSON.stringify(failure), "denied");
      assert.lengthOf(shop.payments, 1);
      const { allowed } = yield* access;
      assert.isFalse(allowed);
      const { purchaseId } = failure;
      const bindings = db.all(app.synza_stripe_purchase.where({ purchaseId }));
      assert.isEmpty(yield* bindings);
      const [pending] = yield* db.all(app.synza_purchase.where({ id: purchaseId }));
      assert.isNull(pending.acceptedAt);
      assert.strictEqual(pending.route, "direct");
      const grants = yield* db.all(app.synza_entitlement.where({ purchaseId }));
      assert.isEmpty(grants);
      const beforeRecovery = yield* activity;
      assert.isEmpty(beforeRecovery);
      const result = yield* purchase(context(db, connect()), { ...buyer, purchaseId });
      assert.deepInclude(result, { purchaseId, status: "accepted" });
      const [linked] = yield* bindings;
      assert.deepInclude(linked, { stripePaymentIntentId: "pi_pack" });
      assert.lengthOf(shop.payments, 1);
      const events = yield* activity;
      assert.lengthOf(events, 1);
      const { balance } = yield* access;
      assert.deepStrictEqual(balance, { remaining: 1000n });
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect.each(["direct", "checkout"] as const)(
  "lost %s response: concurrent recovery keeps the route",
  (route) =>
    Effect.gen(function* () {
      const { context, connect, shop, activity, access, db } = yield* store();
      shop.loseResponse = true;
      if (route === "checkout") shop.preference = () => customerWithDefault("cus_buyer", null);
      const failure = yield* Effect.flip(
        purchase(context(db), { ...checkout, interaction: "interactive" }),
      );
      if (failure._tag !== "PaymentDispatchUnknown")
        return assert.fail("Expected a recoverable purchase");
      const { purchaseId } = failure;
      assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
      const [reservation] = yield* db.all(app.synza_purchase);
      assert.deepInclude(reservation, {
        id: purchaseId,
        route: route === "direct" ? "direct" : "hosted",
      });
      shop.preference = () =>
        customerWithDefault("cus_buyer", route === "checkout" ? "pm_new" : null);
      if (route === "direct")
        Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      else Object.assign(shop.session, { status: "complete", payment_status: "paid" });
      const resume = { ...buyer, purchaseId };
      const conflict = yield* Effect.flip(
        purchase(context(db), { ...resume, interaction: "hosted" }),
      );
      assert.strictEqual(conflict._tag, "PurchaseConflict");
      const results = yield* Effect.forEach(
        [connect(), connect()],
        (stripe) => purchase(context(db, stripe), resume),
        { concurrency: 2 },
      );
      for (const result of results) assert.deepInclude(result, { purchaseId, status: "accepted" });
      assert.strictEqual(shop.preferenceReads, 1);
      const bindings = yield* db.all(app.synza_stripe_purchase);
      assert.lengthOf(bindings, 1);
      assert.deepInclude(bindings[0], {
        purchaseId,
        stripePaymentIntentId: route === "direct" ? "pi_pack" : null,
        stripeCheckoutSessionId: route === "checkout" ? "cs_pack" : null,
      });
      assert.lengthOf(shop.payments, 1);
      const [accepted] = yield* db.all(app.synza_purchase);
      assert.strictEqual(accepted.route, reservation.route);
      const events = yield* activity;
      assert.lengthOf(events, 1);
      const { balance } = yield* access;
      assert.deepStrictEqual(balance, { remaining: 1000n });
    }),
);

// @lat: [[purchase#Accept payment]]
it.effect("conflicting claims on one PaymentIntent grant neither purchase", () =>
  Effect.gen(function* () {
    const { purchase, shop, access, activity } = yield* store();
    const first = yield* purchase(buy);
    // Stripe returns the existing Intent with a different purchase reference.
    const second = yield* Effect.flip(purchase(buy));
    if (second._tag !== "PurchaseContinuationFailed")
      return assert.fail("Expected a link conflict");
    assert.deepInclude(Redacted.value(second.cause), {
      _tag: "PaymentReferenceConflict",
      reason: "Conflicting",
    });
    assert.notStrictEqual(second.purchaseId, first.purchaseId);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const [original, duplicate] = yield* Effect.forEach(
      [first, second],
      ({ purchaseId }) => Effect.flip(purchase({ ...buyer, purchaseId })),
      { concurrency: 2 },
    );
    assert.deepInclude(original, {
      _tag: "PaymentMismatch",
      field: "PaymentIntent purchase reference",
    });
    assert.deepInclude(duplicate, { _tag: "PaymentReferenceConflict", reason: "Conflicting" });
    const { allowed } = yield* access;
    assert.isFalse(allowed);
    const events = yield* activity;
    assert.isEmpty(events);
  }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["IncompleteResults", "MultipleMatches"] as const)(
  "Checkout discovery leaves the payment unresolved: %s",
  (reason) =>
    Effect.gen(function* () {
      const { purchase, shop, history } = yield* store();
      shop.loseResponse = true;
      const lost = yield* Effect.flip(purchase(checkout));
      if (lost._tag !== "PaymentDispatchUnknown") return assert.fail("Expected lost response");
      const { purchaseId } = lost;
      Object.assign(shop.session, { status: "complete", payment_status: "paid" });
      if (reason === "IncompleteResults") shop.sessions.has_more = true;
      else shop.sessions.data.push({ ...shop.session, id: "cs_other" });

      const failure = yield* Effect.flip(purchase({ ...buyer, purchaseId }));
      assert.deepInclude(failure, {
        _tag: "PaymentMatchUnresolved",
        reason: { _tag: reason },
        resources: "Checkout Sessions",
        reference: { purchaseId },
      });
      assert.strictEqual(errorCode(failure), "OUTCOME_UNKNOWN");
      const page = yield* history;
      assert.strictEqual(page.total, 0);
      assert.lengthOf(shop.payments, 1);
    }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect("recovers a lost Checkout response with one Session lookup by Intent", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, history } = yield* store();
    shop.loseResponse = true;
    const failure = yield* Effect.flip(purchase(checkout));
    if (failure._tag !== "PaymentDispatchUnknown") return assert.fail("Expected lost response");
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200, metadata: {} });
    Object.assign(shop.session, {
      payment_intent: shop.intent.id,
      status: "complete",
      payment_status: "paid",
    });
    yield* deliver("evt_recovered");
    assert.deepStrictEqual(shop.sessionLookups, [shop.intent.id]);
    assert.isEmpty(shop.invoiceLookups);
    const page = yield* history;
    assert.deepStrictEqual(
      page.data.map((row) => row.purchaseId),
      [failure.purchaseId],
    );
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect("paid Checkout uses Session evidence without fetching the linked Intent", () =>
  Effect.gen(function* () {
    const { purchase, shop, access, db } = yield* store();
    const { purchaseId } = yield* purchase(checkout);
    Object.assign(shop.session, {
      status: "complete",
      payment_status: "paid",
      payment_intent: shop.intent.id,
      line_items: shop.items,
    });
    shop.failIntentRead = true;
    const before = shop.requests;
    const result = yield* purchase({ ...buyer, purchaseId });
    assert.strictEqual(result.status, "accepted");
    assert.strictEqual(shop.requests - before, 1);
    const [binding] = yield* db.all(app.synza_stripe_purchase);
    assert.deepInclude(binding, {
      purchaseId,
      stripeCheckoutSessionId: shop.session.id,
      stripePaymentIntentId: shop.intent.id,
    });
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect.each(["payment_intent.succeeded", "checkout.session.completed"] as const)(
  "paid Checkout rejects contradictory Intent evidence from %s",
  (event) =>
    Effect.gen(function* () {
      const { purchase, shop, deliver, access, history } = yield* store();
      const { purchaseId } = yield* purchase(checkout);
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: event === "checkout.session.completed" ? shop.intent : shop.intent.id,
      });
      shop.intent.metadata.synza_purchase_id = purchaseId;
      for (const [status, amount] of [
        ["processing", 0],
        ["canceled", 0],
        ["succeeded", -1],
      ] as const) {
        shop.intent.status = status;
        shop.intent.amount_received = amount;
        const failure = yield* Effect.flip(deliver("evt_paid", event));
        assert.strictEqual(failure._tag, "InvalidStripeResponse", status);
        const { allowed } = yield* access;
        assert.isFalse(allowed);
        const page = yield* history;
        assert.strictEqual(page.total, 0);
      }
      Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      yield* deliver("evt_paid", event);
      const { allowed } = yield* access;
      assert.isTrue(allowed);
    }),
);

// @lat: [[purchase#Accept payment]]
it.effect("an unavailable item read cannot bind a Session for another Purchase's Intent", () =>
  Effect.gen(function* () {
    const { db, purchase, shop, activity } = yield* store();
    const direct = yield* purchase(buy);
    const bindings = db.all(app.synza_stripe_purchase);
    const before = yield* bindings;
    assert.deepInclude(before[0], {
      purchaseId: direct.purchaseId,
      stripePaymentIntentId: shop.intent.id,
    });
    Object.assign(shop.session, { payment_intent: shop.intent.id });
    shop.omitItems = shop.failCheckoutRead = true;
    const result = yield* Effect.exit(purchase(checkout));
    if (Exit.isSuccess(result)) return assert.fail("Expected a read failure");
    assert.deepStrictEqual(yield* bindings, before);
    assert.isEmpty(yield* activity);
  }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect.each(["payment_intent", "transport", "JSON", "line_items"])(
  "continues the original Checkout after failed verification: %s",
  (field) =>
    Effect.gen(function* () {
      const { db, purchase, shop, activity, access } = yield* store();
      if (field === "payment_intent") Object.assign(shop.session, { payment_intent: {} });
      else {
        shop.omitItems = true;
        shop.failCheckoutRead = field === "transport";
        shop.itemsResponse = () => (field === "JSON" ? new Response("{") : Response.json({}));
      }
      const error = yield* Effect.flip(purchase(checkout));
      const [row] = yield* db.all(app.synza_purchase);
      if (field === "transport") {
        if (error._tag !== "PurchaseContinuationFailed")
          return assert.fail("Expected item read failure");
        assert.deepInclude(Redacted.value(error.cause), { _tag: "StripeReadFailed" });
      } else {
        if (error._tag !== "PaymentMismatch") return assert.fail("Expected a payment mismatch");
        assert.deepInclude(error, { field, purchaseId: row.id });
        if (field === "payment_intent")
          assert.deepInclude(error.cause, { _tag: "InvalidStripeResponse", field });
      }
      assert.isNull(row.acceptedAt);
      assert.deepInclude((yield* db.all(app.synza_stripe_purchase))[0], {
        purchaseId: row.id,
        stripeCheckoutSessionId: shop.session.id,
        stripePaymentIntentId: null,
      });
      assert.isFalse((yield* access).allowed);
      assert.isEmpty(yield* activity);
      shop.failCheckoutRead = false;
      shop.itemsResponse = () => Response.json(shop.items);
      Object.assign(shop.session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: null,
      });
      const recovered = yield* purchase({ ...buyer, purchaseId: row.id });
      assert.deepInclude(recovered, { purchaseId: row.id, status: "accepted" });
      assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
      assert.lengthOf(yield* activity, 1);
      assert.lengthOf(shop.payments, 1);
      assert.isEmpty(shop.sessionLookups);
    }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect.each(["transport", "JSON", "payment_intent"])(
  "keeps the discovered Session when its delayed Intent cannot be read: %s",
  (field) =>
    Effect.gen(function* () {
      const { db, purchase, shop, activity, access } = yield* store();
      shop.loseResponse = true;
      const failure = yield* Effect.flip(purchase(checkout));
      if (failure._tag !== "PaymentDispatchUnknown") return assert.fail("Expected lost response");
      const key = { ...buyer, purchaseId: failure.purchaseId };
      Object.assign(shop.session, { status: "complete", payment_intent: shop.intent.id });
      shop.intent.metadata.synza_purchase_id = key.purchaseId;
      shop.failIntentRead = field === "transport";
      shop.intentResponse = () => (field === "JSON" ? new Response("{") : Response.json({}));
      const error = yield* Effect.flip(purchase(key));
      if (field === "transport") assert.strictEqual(error._tag, "StripeReadFailed");
      else assert.deepInclude(error, { _tag: "PaymentMismatch", field });
      assert.deepInclude((yield* db.all(app.synza_stripe_purchase))[0], {
        purchaseId: key.purchaseId,
        stripeCheckoutSessionId: shop.session.id,
        stripePaymentIntentId: null,
      });
      assert.isFalse((yield* access).allowed);
      assert.isEmpty(yield* activity);
      shop.failIntentRead = false;
      shop.intentResponse = () => Response.json(shop.intent);
      assert.strictEqual((yield* purchase(key)).status, "pending");
      assert.isFalse((yield* access).allowed);
      assert.isEmpty(yield* activity);
      shop.session.payment_status = "paid";
      assert.strictEqual((yield* purchase(key)).status, "accepted");
      assert.lengthOf(yield* activity, 1);
      assert.lengthOf(shop.sessionLookups, 1);
      assert.lengthOf(shop.payments, 1);
    }),
);

// @lat: [[purchase#Purchase results]]
it.effect("a delayed Checkout payment needs intervention only after it fails", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, access, activity } = yield* store();
    const { purchaseId } = yield* purchase(checkout);
    const key = { ...buyer, purchaseId };
    Object.assign(shop.session, { status: "complete", payment_intent: shop.intent.id });
    shop.intent.metadata.synza_purchase_id = purchaseId;
    assert.strictEqual((yield* purchase(key)).status, "pending");
    shop.intent.status = "requires_payment_method";
    yield* deliver("evt_failed", "checkout.session.async_payment_failed");
    assert.strictEqual((yield* Effect.flip(purchase(key)))._tag, "PaymentRequired");
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    assert.lengthOf(shop.payments, 1);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect("Checkout completion waits for payment and an exact single item", () =>
  Effect.gen(function* () {
    const { purchase, getPurchase, deliver, shop, access, history } = yield* store();
    shop.failCheckoutRead = true;
    const { purchaseId, paymentUrl } = yield* purchase(checkout);
    assert.strictEqual(paymentUrl, shop.session.url);
    const before = shop.requests;
    const local = yield* getPurchase({ ...buyer, purchaseId });
    assert.isNull(local?.acceptedAt);
    assert.notProperty(local, "paymentUrl");
    assert.strictEqual(shop.requests, before);
    shop.failCheckoutRead = false;
    // @lat: [[billingApi#Shared representations]]
    for (const url of [
      "not a URL",
      "https://pay.test/a b",
      "https://pay.test/a\\b",
      "https://pay.test/pi_secret_value",
    ]) {
      shop.session.url = url;
      const unavailable = yield* Effect.flip(purchase({ ...buyer, purchaseId }));
      assert.strictEqual(unavailable._tag, "PaymentRequired");
    }
    assert.deepInclude(shop.payments[0], {
      customer: "cus_buyer",
      mode: "payment",
      client_reference_id: purchaseId,
      "payment_intent_data[metadata][synza_purchase_id]": purchaseId,
      "line_items[0][price]": "price_pack",
      "line_items[0][quantity]": "1",
    });
    shop.session.status = "complete";
    yield* deliver("evt_open", "checkout.session.completed");
    const unpaid = yield* access;
    assert.isFalse(unpaid.allowed);
    shop.session.payment_status = "paid";
    for (const [more, price, quantity] of [
      [true, "price_pack", 1],
      [false, "price_other", 1],
      [false, "price_pack", 2],
    ] as const) {
      shop.items.has_more = more;
      shop.items.data[0].price.id = price;
      shop.items.data[0].quantity = quantity;
      const error = yield* Effect.flip(
        deliver("evt_settle", "checkout.session.async_payment_succeeded"),
      );
      assert.strictEqual(error._tag, "PaymentMismatch");
      const page = yield* history;
      assert.strictEqual(page.total, 0);
      const { allowed } = yield* access;
      assert.isFalse(allowed);
    }
    shop.items.data[0].quantity = 1;
    Object.assign(shop.session, { payment_intent: {} });
    const malformed = yield* Effect.flip(
      deliver("evt_settle", "checkout.session.async_payment_succeeded"),
    );
    assert.strictEqual(malformed._tag, "InvalidStripeResponse");
    const invalid = yield* access;
    assert.isFalse(invalid.allowed);
    shop.session.payment_intent = null;
    yield* deliver("evt_settle", "checkout.session.async_payment_succeeded");
    const { balance } = yield* access;
    assert.deepStrictEqual(balance, { remaining: 1000n });
  }),
);

// @lat: [[purchase#Purchase scenarios]]
it.effect("zero-total Checkout accepts a plan without features only at zero", () =>
  Effect.gen(function* () {
    const { purchase, deliver, shop, history, db } = yield* store([]);
    const { purchaseId } = yield* purchase(checkout);
    Object.assign(shop.session, { status: "complete", payment_status: "no_payment_required" });
    yield* Effect.flip(deliver("evt_free", "checkout.session.completed"));
    const pending = yield* history;
    assert.strictEqual(pending.total, 0);
    shop.session.amount_total = 0;
    yield* deliver("evt_free", "checkout.session.completed");
    const accepted = yield* history;
    assert.deepInclude(accepted.data[0], { purchaseId, includes: [], amount: 200n });
    const [binding] = yield* db.all(app.synza_stripe_purchase);
    assert.strictEqual(binding.stripeCheckoutSessionId, shop.session.id);
  }),
);
