/* Run paid Start commands and signed deliveries against Jazz and scripted Stripe responses. */
import { assert } from "@effect/vitest";
import { Effect, Result } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";
import type { Plan } from "synza/catalog";

import { catalogProvider } from "#catalog/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { apiVersion } from "#setup/protocol.ts";
import { subscriptionProvider } from "#subscription/preparation.ts";
import { handleWebhook } from "#webhook/events.ts";

import { retainCatalog } from "../../../synza/src/catalog/retention.ts";
import { saveCustomer } from "../../../synza/src/customer/save.ts";
import { subscribe as subscribePlan } from "../../../synza/src/subscription/start.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
export const free = plan({
  id: "free",
  default: true,
  group: "base",
  includes: [credits({ limit: 10, reset: "day" })],
});
export const go = plan({
  id: "go",
  group: "base",
  prices: [{ amount: 4, interval: "month" }],
  includes: [credits({ limit: 30, reset: "week" })],
});
export const usage = { customerId: "org", featureId: "credits", amount: 4 };
export const setup = Effect.fnUntraced(function* (db: JazzDb, plans: readonly Plan[]) {
  const [offer] = yield* retainCatalog(db, app, plans, "usd");
  const planVersionId = Result.getOrThrow(offer).planVersionId;
  yield* saveCustomer(db, app, plans, "usd", { id: "org" });
  const [owner] = yield* db.all(app.synza_customer);
  yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_customer, {
        customerId: owner.id,
        stripeCustomerId: "cus_org",
      });
      yield* tx.insert(app.synza_stripe_plan, {
        planVersionId,
        billingInterval: "month",
        billingIntervalCount: 1,
        stripeProductId: "prod_go",
        stripePriceId: "price_go",
      });
    }),
  );
  const metadata = { synza_subscription_id: "" };
  const invoiceMetadata = { ...metadata };
  const item = {
    object: "subscription_item",
    id: "si_go",
    subscription: "sub_go",
    quantity: 1,
    current_period_start: 1,
    current_period_end: 2592001,
    price: {
      object: "price",
      id: "price_go",
      currency: "usd",
      recurring: { interval: "month", interval_count: 1 },
    },
  };
  const subscription = {
    object: "subscription",
    id: "sub_go",
    customer: "cus_org",
    status: "active",
    currency: "usd",
    collection_method: "charge_automatically",
    metadata,
    latest_invoice: "in_go",
    cancel_at: null,
    cancel_at_period_end: false,
    schedule: null,
    pending_update: null,
    items: { object: "list", has_more: false, data: [item] },
  };
  const invoice = {
    object: "invoice",
    id: "in_go",
    customer: "cus_org",
    currency: "usd",
    billing_reason: "subscription_create",
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: "sub_go", metadata: invoiceMetadata },
    },
    status: "paid",
    created: 1,
    period_start: 1,
    period_end: 2592001,
    total: 400,
    amount_paid: 400,
    amount_remaining: 0,
    number: null,
    description: null,
    hosted_invoice_url: null as string | null,
    attempt_count: 1,
    attempted: true,
    last_finalization_error: null,
    payments: { object: "list", has_more: false, data: [] },
  };
  const intent = {
    object: "payment_intent",
    id: "pi_go",
    customer: "cus_org",
    currency: "usd",
    status: "requires_action",
    next_action: { type: "use_stripe_sdk" },
    client_secret: "pi_go_secret_private",
    latest_charge: "ch_go",
  };
  const session = {
    object: "checkout.session",
    id: "cs_go",
    mode: "subscription",
    customer: "cus_org",
    currency: "usd",
    client_reference_id: "",
    status: "open",
    payment_status: "unpaid",
    amount_total: 400,
    url: "https://checkout.stripe.com/c/pay/cs_go",
    success_url: "https://app.test/done",
    cancel_url: "https://app.test/back",
    subscription: null as string | null,
    invoice: null as string | null,
    line_items: {
      object: "list",
      has_more: false,
      data: [{ quantity: 1, currency: "usd", price: { id: "price_go", currency: "usd" } }],
    },
  };
  const checkout = {
    session,
    requests: [] as URLSearchParams[],
    origins: ["https://app.test"],
    create: (): Response | Promise<Response> => Response.json(session),
    read: (): Response | Promise<Response> => Response.json(session),
    list: (_query: URLSearchParams) => list([session]),
    complete: (payment = "paid") =>
      Object.assign(session, {
        status: "complete",
        payment_status: payment,
        subscription: subscription.id,
        invoice: invoice.id,
      }),
  };
  const state = {
    requests: 0,
    creates: 0,
    listSubscriptions: (_query: URLSearchParams): Response | Promise<Response> =>
      list(state.creates ? [subscription] : []),
    readSubscription: (_query: URLSearchParams) => Response.json(subscription),
    intentResponse: (): Response | Promise<Response> => Response.json(intent),
    invoiceResponse: (): Response | Promise<Response> => Response.json(invoice),
    createResponse: (): Response | Promise<Response> => Response.json(subscription),
  };
  const client = stripeClient(async (method, path, body) => {
    state.requests++;
    if (path === "/v1/customers/cus_org")
      return Response.json({
        object: "customer",
        id: "cus_org",
        invoice_settings: {
          default_payment_method: {
            object: "payment_method",
            type: "card",
            id: "pm_org",
            customer: "cus_org",
          },
        },
      });
    if (method === "POST" && path === "/v1/subscriptions") {
      state.creates++;
      metadata.synza_subscription_id = body.get("metadata[synza_subscription_id]") ?? "";
      invoiceMetadata.synza_subscription_id = metadata.synza_subscription_id;
      return state.createResponse();
    }
    if (method === "POST" && path === "/v1/checkout/sessions") {
      checkout.requests.push(body);
      metadata.synza_subscription_id =
        body.get("subscription_data[metadata][synza_subscription_id]") ?? "";
      invoiceMetadata.synza_subscription_id = metadata.synza_subscription_id;
      session.client_reference_id = body.get("client_reference_id") ?? "";
      return checkout.create();
    }
    assert.strictEqual(method, "GET");
    if (path === "/v1/checkout/sessions") return checkout.list(body);
    if (path === "/v1/checkout/sessions/cs_go") return checkout.read();
    if (path === "/v1/subscriptions") {
      assert.strictEqual(body.get("customer"), "cus_org");
      assert.strictEqual(body.get("status"), "all");
      return state.listSubscriptions(body);
    }
    if (path === "/v1/subscriptions/sub_go") return state.readSubscription(body);
    if (path === "/v1/invoices") return list([invoice]);
    if (path === "/v1/invoices/in_go") return state.invoiceResponse();
    if (path === "/v1/payment_intents/pi_go") return state.intentResponse();
    throw new Error(`Unexpected ${method} ${path}`);
  });
  const notifications: string[] = [];
  const notify = (id: string) =>
    Effect.sync(() => {
      notifications.push(id);
    });
  const subscribe = (input: Record<string, unknown>, database = db, declarations = plans) =>
    subscribePlan(
      {
        db: database,
        tables: app,
        plans: declarations,
        currency: "usd",
        provider: {
          catalog: catalogProvider(app, client),
          subscription: subscriptionProvider({ db: database, tables: app, stripe: client }),
        },
        destinations: { approvedReturnOrigins: checkout.origins, returnUrlBase: undefined },
        notify,
      },
      { customerId: "org", ...input },
    );
  const deliver = (id: string, type: string, database = db) => {
    const secret = "whsec_go";
    const object = type.startsWith("checkout.")
      ? session
      : type.startsWith("invoice.")
        ? invoice
        : subscription;
    const body = JSON.stringify({
      object: "event",
      type,
      id,
      livemode: false,
      api_version: apiVersion,
      data: { object },
    });
    const signature = client.webhooks.generateTestHeaderString({ payload: body, secret });
    return handleWebhook(
      {
        db: database,
        tables: app,
        stripe: client,
        webhook: { secret, livemode: false, account: "acct_go" },
        notify,
      },
      body,
      signature,
    );
  };
  return {
    db,
    client,
    notifications,
    customerId: owner.id,
    checkout,
    subscribe,
    startCheckout: (input: Record<string, unknown>, database = db) =>
      subscribe({ planId: "go", ...input }, database),
    start: (database = db) => subscribe({ planId: "go" }, database),
    deliver,
    requireAuthentication: () => {
      subscription.status = "incomplete";
      invoice.status = "open";
      invoice.amount_remaining = 400;
      invoice.amount_paid = 0;
      Object.assign(invoice.payments, {
        data: [
          {
            object: "invoice_payment",
            id: "inpay_go",
            invoice: invoice.id,
            currency: "usd",
            is_default: true,
            status: "open",
            payment: { type: "payment_intent", payment_intent: intent.id },
          },
        ],
      });
    },
    invoice,
    subscription,
    state,
    item,
    metadata,
    planVersionId,
    intent,
  };
});
export const fixture = memoryDatabase({ app, permissions }).pipe(
  Effect.flatMap((db) => setup(db, [go])),
);

export function list(data: object[], hasMore = false) {
  return Response.json({ object: "list", has_more: hasMore, data });
}

export function apiError() {
  return Response.json({ error: { type: "api_error", message: "failed" } }, { status: 400 });
}
