import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Predicate, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, JazzError, JazzWriteRejected } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { stripe } from "@synza/stripe";
import { feature, plan } from "synza/catalog";
import { createSynza } from "synza/effect";

import { catalogProvider } from "#catalog/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { purchaseProvider } from "#purchase/provider.ts";
import { apiVersion } from "#setup/protocol.ts";
import { handleWebhook } from "#webhook/events.ts";

import { publishCatalog } from "../../../synza/src/catalog/publication.ts";
import { check, report } from "../../../synza/src/entitlement/usage.ts";
import type { PurchaseKey } from "../../../synza/src/purchase/input.ts";
import { getPurchase, listPurchases, purchase } from "../../../synza/src/purchase/operations.ts";
import type { PurchaseInput } from "../../../synza/src/purchase/operations.ts";
import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";
import { missingCard, rejectCard, saveCard } from "../payment-method/card.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const buyer = { customerId: "workspace" };
const buy = { ...buyer, planId: "pack" };
const usage = { ...buyer, featureId: "credits" };
const checkout = {
  ...buy,
  forceCheckout: true,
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
    requests: 0,
    intentResponse: (): Response | Promise<Response> => Response.json(intent),
    rejectedCard: null as "missing" | "attached" | null,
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
        case "POST /v1/customers":
          return Response.json({
            object: "customer",
            id: "cus_buyer",
            metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
          });
        case "POST /v1/payment_intents":
          shop.payments.push(Object.fromEntries(body));
          if (shop.rejectedCard) return rejectCard("payment_method");
          intent.metadata.synza_purchase_id = body.get("metadata[synza_purchase_id]") ?? "";
          return Response.json(shop.loseResponse ? {} : intent);
        case "GET /v1/customers/cus_buyer/payment_methods/pm_card":
          return shop.rejectedCard === "missing"
            ? missingCard()
            : Response.json({ id: "pm_card", object: "payment_method", customer: "cus_buyer" });
        case "POST /v1/checkout/sessions":
          shop.payments.push(Object.fromEntries(body));
          session.client_reference_id = body.get("client_reference_id") ?? "";
          return Response.json(
            shop.loseResponse
              ? {}
              : {
                  ...session,
                  ...(body.get("expand[0]") === "line_items" && { line_items: items }),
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
          return Response.json({ object: "list", data: [session], has_more: false });
        case "GET /v1/checkout/sessions/cs_pack":
          if (shop.failCheckoutRead) return Response.json({}, { status: 400 });
          return Response.json(session);
        case "GET /v1/checkout/sessions/cs_pack/line_items":
          if (shop.failCheckoutRead) return Response.json({}, { status: 400 });
          return Response.json(items);
        default:
          throw new Error(`Unexpected Stripe request: ${method} ${path}`);
      }
    });
  return { shop, connect };
}

const store = Effect.fnUntraced(function* (includes = [credits({ limit: 1000 })]) {
  const db = yield* memoryDatabase({ app, permissions });
  const { shop, connect } = stripeShop();
  const client = connect();
  const plans = [plan({ id: "pack", prices: [{ amount: 2 }], includes })];
  yield* publishCatalog(
    {
      db,
      tables: app,
      storage: { type: "memory", appId: "shop" },
      destination: "shop",
      provider: catalogProvider(app, client),
    },
    plans,
    "usd",
    { approve: () => true },
  );
  yield* saveCustomer(db, app, plans, "usd", { id: buyer.customerId });
  const card = yield* saveCard(db, buyer.customerId);
  const context = (db: JazzDb, stripe = client) =>
    ({
      db,
      tables: app,
      plans,
      currency: "usd",
      provider: {
        catalog: catalogProvider(app, stripe),
        purchase: purchaseProvider({ db, tables: app, stripe }),
      },
      destinations: { approvedReturnOrigins: ["https://shop.test"], returnUrlBase: undefined },
    }) as const;
  const ctx = context(db);
  const deliver = (
    id: string,
    type = "payment_intent.succeeded",
    options: {
      event?: Record<string, unknown>;
      signingSecret?: string;
      database?: JazzDb;
    } = {},
  ) => {
    const secret = "whsec_shop";
    const object = type.startsWith("checkout.") ? shop.session : shop.intent;
    const body = JSON.stringify({
      id,
      object: "event",
      type,
      api_version: apiVersion,
      livemode: false,
      data: { object },
      ...options.event,
    });
    const signature = client.webhooks.generateTestHeaderString({
      payload: body,
      secret: options.signingSecret ?? secret,
    });
    return handleWebhook(
      {
        tables: app,
        stripe: client,
        db: options.database ?? db,
        webhook: { secret, livemode: false, account: "acct_shop" },
      },
      body,
      signature,
    );
  };
  return {
    card,
    context,
    connect,
    purchase: (input: PurchaseInput) => purchase(ctx, input),
    getPurchase: (input: PurchaseKey) => getPurchase(ctx, input),
    shop,
    deliver,
    receipts: db.all(app.synza_stripe_webhook_event),
    db,
    access: check(db, app, plans, usage),
    spend: report(db, app, plans, { ...usage, amount: 30 }),
    history: listPurchases(ctx, buyer),
    activity: db.all(app.synza_activity_log.where({ kind: "purchase.accepted" })),
    addCustomer: (id: string) => saveCustomer(db, app, plans, "usd", { id }),
  };
});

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
      provider: stripe({
        client: connect(),
        account: "acct_shop",
        livemode: false,
        webhookSecret: "whsec_shop",
      }),
    });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: buyer.customerId });
    yield* saveCard(Jazz.fromDb(jazz.db), buyer.customerId);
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
    const requests = shop.requests;
    // @lat: [[paymentMethod#List payment methods]]
    const methods = yield* billing.listPaymentMethods(buyer);
    assert.deepInclude(methods.data[0], { paymentMethodId: "pm_card", isDefault: true });
    assert.strictEqual(
      (yield* Effect.flip(billing.listPaymentMethods({ customerId: "missing" }))).code,
      "NOT_FOUND",
    );
    assert.strictEqual(
      (yield* Effect.flip(billing.listPaymentMethods({ ...buyer, limit: 0 }))).code,
      "INVALID_INPUT",
    );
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
      status: "accepted",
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
    assert.deepStrictEqual(yield* purchase({ ...buyer, purchaseId: result.purchaseId }), result);
    assert.lengthOf(shop.payments, 1);
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(yield* activity, 1);
  }),
);

// @lat: [[stripe#Payment route selection]]
it.effect("rejects a Purchase if the selected card detaches before acceptance", () =>
  Effect.gen(function* () {
    const { context, db, deliver, shop } = yield* store();
    const ctx = context(db);
    const payments = ctx.provider.purchase;
    const detach = deliver("evt_detach", "payment_method.detached", {
      event: { data: { object: { object: "payment_method", id: "pm_card" } } },
    });
    const gated = {
      ...payments,
      selectRoute: (...args: Parameters<typeof payments.selectRoute>) =>
        payments.selectRoute(...args).pipe(Effect.tap(() => detach)),
    };
    const result = yield* Effect.flip(
      purchase({ ...ctx, provider: { ...ctx.provider, purchase: gated } }, buy),
    );
    assert.strictEqual(result._tag, "PaymentMethodConflict");
    assert.isEmpty(shop.payments);
    assert.isEmpty(yield* db.all(app.synza_purchase));
    assert.isEmpty(yield* db.all(app.synza_stripe_purchase));
  }),
);

// @lat: [[stripe#Payment route selection]]
it.effect.each(["missing", "attached"] as const)(
  "a rejected Purchase clears only a confirmed stale default: %s",
  (scenario) =>
    Effect.gen(function* () {
      const { purchase, shop, db } = yield* store();
      shop.rejectedCard = scenario;
      const error = yield* Effect.flip(purchase(buy));
      if (error._tag !== "PaymentDispatchUnknown")
        return assert.fail("Expected the original dispatch failure");
      assert.lengthOf(shop.payments, 1);
      const [method] = yield* db.all(app.synza_stripe_payment_method);
      assert.strictEqual(method.isDefault, scenario !== "missing");
      const [payment] = yield* db.all(app.synza_stripe_purchase);
      assert.deepInclude(payment, { purchaseId: error.purchaseId, paymentRoute: "direct" });
      if (scenario === "missing") {
        yield* purchase({ ...checkout, forceCheckout: false });
        assert.strictEqual(shop.payments[1].mode, "payment");
      }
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
    assert.isNull(yield* getPurchase({ customerId: "other", purchaseId }));
    assert.strictEqual((yield* getPurchase(key))?.status, "pending");
    assert.strictEqual((yield* history).total, 0);
    assert.isFalse((yield* access).allowed);
    assert.strictEqual((yield* purchase(key)).status, "accepted");
    assert.deepInclude((yield* history).data[0], {
      purchaseId,
      planId: "pack",
      amount: 200n,
      currency: "usd",
    });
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
    assert.deepStrictEqual(yield* purchase(key), result);
    Object.assign(shop.intent, { client_secret: 42 });
    assert.strictEqual((yield* Effect.flip(getPurchase(key)))._tag, "InvalidStripeResponse");
    shop.intent.client_secret = "pi_pack_secret";
    shop.intent.status = "canceled";
    assert.strictEqual((yield* Effect.flip(getPurchase(key)))._tag, "PaymentRequired");
    assert.isFalse((yield* access).allowed);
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
        assert.deepStrictEqual(failure.reason, { _tag: "Destination", field, eventId: id });
      }
      assert.isEmpty(yield* receipts);
      assert.strictEqual(shop.requests, before);
    }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect("a lost claim verdict blocks Stripe reads until takeover", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, db, receipts, access, activity } = yield* store();
    yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const before = shop.requests;
    const database: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(
            Effect.andThen(
              Effect.fail(new JazzError({ operation: "serializableTransaction", cause: "lost" })),
            ),
          ),
    };
    assert.deepInclude(yield* Effect.flip(deliver("evt_lost", undefined, { database })), {
      _tag: "WebhookAcceptanceUnknown",
    });
    const [claim] = yield* receipts;
    assert.strictEqual(claim.status, "processing");
    assert.deepInclude(yield* Effect.flip(deliver("evt_lost")), { _tag: "ActiveClaim" });
    assert.strictEqual(shop.requests, before);
    assert.deepStrictEqual(yield* receipts, [claim]);
    assert.isEmpty(
      yield* db.all(app.synza_activity_log.where({ kind: "webhook.processing_failed" })),
    );
    assert.isFalse((yield* access).allowed);
    yield* TestClock.adjust(300_000);
    yield* deliver("evt_lost");
    assert.deepInclude((yield* receipts)[0], { id: claim.id, status: "processed" });
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(yield* activity, 1);
  }),
);

// @lat: [[webhookProcessing#Processing protocol#Receipt transitions]]
it.effect("expiry alone does not revoke the original worker's claim", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, receipts, access, activity } = yield* store();
    yield* purchase(buy);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const gate = yield* Deferred.make<(response: Response) => void>();
    shop.intentResponse = () =>
      new Promise<Response>((resolve) => {
        Deferred.doneUnsafe(gate, Effect.succeed(resolve));
      });
    const worker = yield* Effect.forkChild(deliver("evt_slow"));
    const release = yield* Deferred.await(gate);
    const [claim] = yield* receipts;
    yield* TestClock.adjust(300_001);
    release(Response.json(shop.intent));
    yield* Fiber.join(worker);
    assert.deepInclude((yield* receipts)[0], {
      id: claim.id,
      status: "processed",
      attemptCount: 1,
    });
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(yield* activity, 1);
  }),
);

// @lat: [[webhookProcessing#Processing protocol#Receipt transitions]]
it.effect.each(["success", "failure"])("a late %s cannot change the replacement claim", (late) =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, receipts, access, activity, db } = yield* store();
    yield* purchase(buy);
    shop.intent.status = "succeeded";
    shop.intent.amount_received = 200;
    const gate = yield* Deferred.make<(response: Response) => void>();
    shop.intentResponse = () =>
      new Promise<Response>((resolve) => {
        Deferred.doneUnsafe(gate, Effect.succeed(resolve));
      });
    const first = yield* Effect.forkChild(Effect.result(deliver("evt_race")));
    const release = yield* Deferred.await(gate);
    const [original] = yield* receipts;
    assert.strictEqual(original.status, "processing");
    assert.strictEqual(original.attemptCount, 1);
    shop.intentResponse = () => Response.json(shop.intent);
    const before = shop.requests;
    yield* TestClock.adjust(299_999);
    assert.deepInclude(yield* Effect.flip(deliver("evt_race")), { _tag: "ActiveClaim" });
    assert.strictEqual(shop.requests, before);
    assert.deepStrictEqual(yield* receipts, [original]);
    yield* TestClock.adjust(1);
    const takeover = yield* Deferred.make<(response: Response) => void>();
    shop.intentResponse = () =>
      new Promise<Response>((resolve) => {
        Deferred.doneUnsafe(takeover, Effect.succeed(resolve));
      });
    const second = yield* Effect.forkChild(deliver("evt_race"));
    const finish = yield* Deferred.await(takeover);
    const [replacement] = yield* receipts;
    assert.strictEqual(replacement.id, original.id);
    assert.strictEqual(replacement.attemptCount, 2);
    assert.strictEqual(replacement.status, "processing");
    assert.strictEqual(replacement.claimedAt.getTime() - original.claimedAt.getTime(), 300_000);
    release(Response.json(late === "success" ? shop.intent : { ...shop.intent, id: "pi_wrong" }));
    const result = yield* Fiber.join(first);
    assert.ok(result._tag === "Failure");
    assert.deepInclude(result.failure, {
      _tag: late === "success" ? "LostClaim" : "InvalidStripeResponse",
    });
    assert.isEmpty(
      yield* db.all(app.synza_activity_log.where({ kind: "webhook.processing_failed" })),
    );
    assert.deepStrictEqual(yield* receipts, [replacement]);
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    finish(Response.json(shop.intent));
    yield* Fiber.join(second);
    const completed = yield* receipts;
    assert.lengthOf(completed, 1);
    assert.deepInclude(completed[0], { id: original.id, status: "processed", attemptCount: 2 });
    assert.isNotNull(completed[0].processedAt);
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(yield* activity, 1);
  }),
);

const rejectedCompletion = Effect.fnUntraced(function* (recordingError?: JazzError) {
  const fixture = yield* store();
  const { purchase, shop, db } = fixture;
  yield* purchase(buy);
  shop.intent.status = "succeeded";
  shop.intent.amount_received = 200;
  const rejection = new JazzError({ operation: "update", cause: "receipt write rejected" });
  const database: JazzDb = {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        body({
          ...tx,
          update: (table, id, changes) => {
            if (
              Object.is(table, app.synza_stripe_webhook_event) &&
              Predicate.hasProperty(changes, "status")
            ) {
              if (changes.status === "failed" && recordingError) return Effect.fail(recordingError);
              if (changes.status === "processed") return Effect.fail(rejection);
            }
            return tx.update(table, id, changes);
          },
        }),
      ),
  };
  const exit = yield* Effect.exit(fixture.deliver("evt_retry", undefined, { database }));
  if (Exit.isSuccess(exit)) return assert.fail("Expected receipt rejection");
  const errors = exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
  return { ...fixture, rejection, errors };
});

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect("a rejected failure write preserves both receipt errors", () =>
  Effect.gen(function* () {
    const recordingError = new JazzError({ operation: "update", cause: "failure write rejected" });
    const { errors, rejection, receipts } = yield* rejectedCompletion(recordingError);
    assert.deepStrictEqual(errors, [rejection, recordingError]);
    assert.strictEqual((yield* receipts)[0].status, "processing");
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
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    assert.strictEqual((yield* history).total, 0);
    const failures = db.all(app.synza_activity_log.where({ kind: "webhook.processing_failed" }));
    const recorded = yield* failures;
    assert.lengthOf(recorded, 1);
    assert.deepStrictEqual(recorded[0].details, {
      receiptId: failed[0].id,
      code: "LOCAL_ACCEPTANCE",
    });
    yield* deliver("evt_retry");
    const completed = yield* receipts;
    assert.lengthOf(completed, 1);
    assert.deepInclude(completed[0], {
      id: failed[0].id,
      status: "processed",
      attemptCount: 2,
      lastFailureCode: null,
    });
    yield* deliver("evt_retry");
    assert.deepStrictEqual(yield* receipts, completed);
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(yield* activity, 1);
    assert.deepStrictEqual(yield* failures, recorded);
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
    assert.strictEqual((yield* Effect.flip(deliver("evt_paid")))._tag, "PaymentMismatch");
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    shop.intent.amount_received = 200;
    yield* deliver("evt_paid");
    yield* spend;
    // @lat: [[webhookProcessing#Receipt and effect acceptance]]
    const before = shop.requests;
    yield* deliver("evt_paid");
    assert.strictEqual(shop.requests, before);
    yield* deliver("evt_again");
    assert.strictEqual((yield* purchase({ ...buyer, purchaseId })).status, "accepted");
    assert.deepStrictEqual((yield* access).balance, { remaining: 970n });
    assert.lengthOf(yield* activity, 1);
    assert.lengthOf(shop.payments, 1);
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
    assert.isFalse((yield* access).allowed);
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
      assert.isFalse((yield* access).allowed);

      shop.failIntentRead = false;
      shop.intent.status = "succeeded";
      shop.intent.amount_received = 200;
      const result = yield* purchase({ ...buyer, purchaseId });
      assert.deepInclude(result, { purchaseId, status: "accepted" });
      assert.lengthOf(shop.payments, 1);
      assert.isTrue((yield* access).allowed);
    }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["direct", "checkout"] as const)("does not retain a blank %s payment ID", (route) =>
  Effect.gen(function* () {
    const { db, purchase, shop, access } = yield* store();
    const resource = route === "direct" ? shop.intent : shop.session;
    resource.id = " ";
    const failure = yield* Effect.flip(purchase(route === "direct" ? buy : checkout));
    if (failure._tag !== "PaymentDispatchUnknown")
      return assert.fail("Expected an uncertain dispatch");
    const bindings = yield* db.all(app.synza_stripe_purchase);
    assert.lengthOf(bindings, 1);
    assert.deepInclude(bindings[0], {
      purchaseId: failure.purchaseId,
      paymentRoute: route,
      stripeCheckoutSessionId: null,
      stripePaymentIntentId: null,
    });
    assert.lengthOf(shop.payments, 1);
    assert.isFalse((yield* access).allowed);
  }),
);

// @lat: [[stripe#Payment route selection]]
it.effect("retains the Checkout Session when creation returns a malformed Intent link", () =>
  Effect.gen(function* () {
    const { db, purchase, shop, access, activity } = yield* store();
    Object.assign(shop.session, { payment_intent: {} });
    const failure = yield* Effect.flip(purchase(checkout));
    if (failure._tag !== "PurchaseContinuationFailed") return assert.fail("Expected a purchase ID");
    const { purchaseId } = failure;
    assert.deepInclude(Redacted.value(failure.cause), {
      _tag: "InvalidStripeResponse",
      field: "payment_intent",
    });
    const links = yield* db.all(app.synza_stripe_purchase.where({ purchaseId }));
    assert.deepInclude(links[0], {
      stripeCheckoutSessionId: shop.session.id,
      stripePaymentIntentId: null,
    });
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
    Object.assign(shop.session, {
      payment_intent: null,
      status: "complete",
      payment_status: "paid",
    });
    assert.deepInclude(yield* purchase({ ...buyer, purchaseId }), {
      purchaseId,
      status: "accepted",
    });
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    assert.lengthOf(shop.payments, 1);
    assert.lengthOf(yield* activity, 1);
  }),
);

// @lat: [[purchase#Buy a Plan]]
it.effect("a rejected link write keeps the Stripe ID without repeating payment", () =>
  Effect.gen(function* () {
    const { db, context, connect, shop, access, activity } = yield* store();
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
            shop.payments.length ? Effect.fail(rejection) : db.serializableTransaction(body),
        }),
        buy,
      ),
    );
    if (failure._tag !== "PaymentLinksFailed") return assert.fail("Expected a link write failure");
    assert.strictEqual(failure.outcome, "not_saved");
    assert.deepStrictEqual(failure.links.intentId, Option.some("pi_pack"));
    assert.strictEqual(Redacted.value(failure.cause), rejection);
    assert.notInclude(JSON.stringify(failure), "denied");
    assert.lengthOf(shop.payments, 1);
    assert.isFalse((yield* access).allowed);
    const { purchaseId } = failure;
    const bindings = db.all(app.synza_stripe_purchase.where({ purchaseId }));
    assert.isNull((yield* bindings)[0].stripePaymentIntentId);
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    const result = yield* purchase(context(db, connect()), { ...buyer, purchaseId });
    assert.deepInclude(result, { purchaseId, status: "accepted" });
    assert.deepInclude((yield* bindings)[0], { stripePaymentIntentId: "pi_pack", amount: 200n });
    assert.lengthOf(shop.payments, 1);
    assert.lengthOf(yield* activity, 1);
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
  }),
);

// @lat: [[purchase#Handle uncertain payment]]
it.effect.each(["direct", "checkout"] as const)(
  "lost %s response: concurrent recovery keeps the route",
  (route) =>
    Effect.gen(function* () {
      const { context, connect, shop, activity, access, db, card } = yield* store();
      shop.loseResponse = true;
      const remove = db.serializableTransaction((tx) =>
        tx.delete(app.synza_stripe_payment_method, card.id),
      );
      if (route === "checkout") yield* remove;
      const failure = yield* Effect.flip(
        purchase(context(db), { ...checkout, forceCheckout: false }),
      );
      if (failure._tag !== "PaymentDispatchUnknown")
        return assert.fail("Expected a recoverable purchase");
      const { purchaseId } = failure;
      if (route === "checkout") yield* saveCard(db, buyer.customerId);
      else yield* remove;
      if (route === "direct")
        Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
      else Object.assign(shop.session, { status: "complete", payment_status: "paid" });
      const resume = { ...buyer, purchaseId, forceCheckout: route === "direct" };
      const results = yield* Effect.forEach(
        [connect(), connect()],
        (stripe) => purchase(context(db, stripe), resume),
        { concurrency: 2 },
      );
      for (const result of results) assert.deepInclude(result, { purchaseId, status: "accepted" });
      const bindings = yield* db.all(app.synza_stripe_purchase);
      assert.lengthOf(bindings, 1);
      assert.deepInclude(bindings[0], {
        purchaseId,
        paymentRoute: route,
        stripePaymentIntentId: route === "direct" ? "pi_pack" : null,
        stripeCheckoutSessionId: route === "checkout" ? "cs_pack" : null,
        amount: route === "direct" ? 200n : null,
      });
      assert.lengthOf(shop.payments, 1);
      assert.lengthOf(yield* activity, 1);
      assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
    }),
);

// @lat: [[purchase#Accept payment]]
it.effect("conflicting claims on one PaymentIntent grant neither purchase", () =>
  Effect.gen(function* () {
    const { purchase, shop, access, activity } = yield* store();
    const first = yield* purchase(buy);
    // Stripe returns the existing Intent with a different purchase reference.
    const second = yield* Effect.flip(purchase(buy));
    if (second._tag !== "PaymentLinksFailed") return assert.fail("Expected a link conflict");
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
    assert.isFalse((yield* access).allowed);
    assert.isEmpty(yield* activity);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect("paid Checkout grants access only after the linked Intent confirms payment", () =>
  Effect.gen(function* () {
    const { purchase, shop, deliver, access, history } = yield* store();
    const { purchaseId } = yield* purchase(checkout);
    Object.assign(shop.session, {
      status: "complete",
      payment_status: "paid",
      payment_intent: shop.intent.id,
    });
    shop.intent.metadata.synza_purchase_id = purchaseId;
    for (const [status, amount] of [
      ["processing", 0],
      ["canceled", 0],
      ["succeeded", -1],
    ] as const) {
      shop.intent.status = status;
      shop.intent.amount_received = amount;
      const failure = yield* Effect.flip(deliver("evt_paid", "checkout.session.completed"));
      assert.strictEqual(failure._tag, "InvalidStripeResponse", status);
      assert.isFalse((yield* access).allowed);
      assert.strictEqual((yield* history).total, 0);
    }
    Object.assign(shop.intent, { status: "succeeded", amount_received: 200 });
    yield* deliver("evt_paid", "checkout.session.completed");
    assert.isTrue((yield* access).allowed);
  }),
);

// @lat: [[stripe#Verification by operation#Purchase payments]]
it.effect("Checkout completion waits for payment and an exact single item", () =>
  Effect.gen(function* () {
    const { purchase, getPurchase, deliver, shop, access, history } = yield* store();
    shop.failCheckoutRead = true;
    const { purchaseId, paymentUrl } = yield* purchase(checkout);
    assert.strictEqual(paymentUrl, shop.session.url);
    shop.failCheckoutRead = false;
    // @lat: [[billingApi#Shared representations]]
    for (const url of [
      "not a URL",
      "https://pay.test/a b",
      "https://pay.test/a\\b",
      "https://pay.test/pi_secret_value",
    ]) {
      shop.session.url = url;
      assert.strictEqual(
        (yield* Effect.flip(getPurchase({ ...buyer, purchaseId })))._tag,
        "PaymentRequired",
      );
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
    assert.isFalse((yield* access).allowed);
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
      assert.strictEqual((yield* history).total, 0);
      assert.isFalse((yield* access).allowed);
    }
    shop.items.data[0].quantity = 1;
    Object.assign(shop.session, { payment_intent: {} });
    const malformed = yield* Effect.flip(
      deliver("evt_settle", "checkout.session.async_payment_succeeded"),
    );
    assert.strictEqual(malformed._tag, "InvalidStripeResponse");
    assert.isFalse((yield* access).allowed);
    shop.session.payment_intent = null;
    yield* deliver("evt_settle", "checkout.session.async_payment_succeeded");
    assert.deepStrictEqual((yield* access).balance, { remaining: 1000n });
  }),
);

// @lat: [[purchase#Purchase scenarios]]
it.effect("zero-total Checkout accepts a plan without features only at zero", () =>
  Effect.gen(function* () {
    const { purchase, deliver, shop, history, db } = yield* store([]);
    const { purchaseId } = yield* purchase(checkout);
    Object.assign(shop.session, { status: "complete", payment_status: "no_payment_required" });
    yield* Effect.flip(deliver("evt_free", "checkout.session.completed"));
    assert.strictEqual((yield* history).total, 0);
    shop.session.amount_total = 0;
    yield* deliver("evt_free", "checkout.session.completed");
    assert.deepInclude((yield* history).data[0], { purchaseId, includes: [], amount: 200n });
    assert.strictEqual((yield* db.all(app.synza_stripe_purchase))[0].amount, 0n);
  }),
);
