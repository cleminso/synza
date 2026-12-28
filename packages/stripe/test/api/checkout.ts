/* Simulate Stripe Start requests and signed deliveries for both payment routes. */
import { createJazz, memory } from "jazz-tools/backend";
import type { JazzDb } from "jazz-tools/effect";

import { apiVersion } from "@synza/stripe";
import { createSynza } from "synza";
import type { BillingEvent, SubscriptionSummary } from "synza";
import { feature, plan } from "synza/catalog";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import type { Catalog } from "../../../synza/src/catalog/versions.ts";
import { createBillingContext } from "../../../synza/src/setup/context.ts";
import { resolveOptions } from "../../../synza/src/setup/options.ts";
import { free } from "../../../synza/test/customer/free.ts";
import { stripeClient } from "../customer/client.ts";
const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const go = plan({
  id: "go",
  group: "base",
  prices: [{ interval: "month", intervalCount: 3, amount: 10 }],
  includes: [credits({ limit: 100, reset: "month" })],
});
export const plus = plan({
  id: "plus",
  group: "base",
  prices: [
    { interval: "month", intervalCount: 3, amount: 20 },
    { interval: "year", amount: 180 },
  ],
  includes: [credits({ limit: 200, reset: "year" })],
});
const origin = "https://shop.test";
const input = {
  customerId: "org",
  planId: "go",
  forceCheckout: true,
  intervalCount: 3,
  successUrl: `${origin}/success`,
  cancelUrl: `${origin}/cancel`,
} as const;
const usage = { customerId: "org", featureId: "credits" };
const accepted = { status: "accepted", paymentUrl: null } as const;
const secret = "whsec_test";

function checkout() {
  const session = {
    object: "checkout.session",
    id: "cs_one",
    mode: "subscription",
    status: "open",
    payment_status: "unpaid",
    customer: "cus_org",
    url: "https://checkout.stripe.com/pay",
    success_url: String(input.successUrl),
    cancel_url: input.cancelUrl,
    client_reference_id: "",
    subscription: null as string | null,
    invoice: null as string | null,
  };
  const item = {
    id: "si_one",
    price: { id: "price_go" },
    quantity: 1,
    current_period_start: 100,
    current_period_end: 200,
  };
  const metadata = { synza_subscription_id: "" };
  const intent = {
    object: "payment_intent",
    id: "pi_one",
    customer: "cus_org",
    currency: "usd",
    status: "requires_action",
    next_action: { type: "use_stripe_sdk" },
    client_secret: "pi_one_secret_test",
  };
  const invoice = {
    object: "invoice",
    id: "in_one",
    customer: "cus_org",
    billing_reason: "subscription_create",
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: "sub_one", metadata },
    },
    currency: "usd",
    status: "paid",
    total: 0,
    amount_paid: 0,
    amount_remaining: 0,
    created: 100,
    period_start: 100,
    period_end: 200,
    number: "A",
    description: null,
    status_transitions: { finalized_at: 100 },
    hosted_invoice_url: "https://invoice.stripe.com/pay",
    payments: {
      object: "list",
      has_more: false,
      data: [
        {
          object: "invoice_payment",
          id: "inpay_one",
          invoice: "in_one",
          currency: "usd",
          status: "open",
          is_default: true,
          payment: { type: "payment_intent", payment_intent: intent },
        },
      ],
    },
    last_finalization_error: null as null | { type: string },
  };
  const subscription = {
    object: "subscription",
    collection_method: "charge_automatically",
    id: "sub_one",
    customer: "cus_org",
    currency: "usd",
    status: "active",
    cancel_at: null as number | null,
    cancel_at_period_end: false,
    metadata,
    latest_invoice: invoice,
    items: { object: "list", data: [item], has_more: false },
  };
  const calls: string[] = [];
  const state = {
    price: (body: URLSearchParams): string =>
      ["500", "2000"].includes(body.get("unit_amount") ?? "")
        ? "price_plus"
        : body.get("unit_amount") === "18000"
          ? "price_annual"
          : "price_go",
    legacy: null as string | null,
    method: "card",
    request: new URLSearchParams(),
    preference: new URLSearchParams(),
    lookup: new URLSearchParams(),
    itemPage: new URLSearchParams(),
    lost: false,
    failInvoice: false,
    adjustments: new Map<string, typeof invoice>(),
    failSubscription: false,
    failItems: false,
    refuseDirect: false,
    hidden: false,
    reject: false,
    retry: false,
    param: "line_items[0][price]",
    ambiguous: false,
    beforeReturn: async () => {},
    beforePreference: async () => {},
    beforeSubscription: async () => {},
    beforeInvoicePayments: () => {},
    schedule: async (_path: string, _body: URLSearchParams): Promise<Response> => {
      throw new Error("unexpected Schedule request");
    },
    update: async (body: URLSearchParams) => {
      state.request = body;
      if (body.get("cancel_at") === "") subscription.cancel_at = null;
      if (body.has("cancel_at_period_end")) {
        subscription.cancel_at_period_end = body.get("cancel_at_period_end") === "true";
        if (subscription.cancel_at_period_end) subscription.cancel_at = item.current_period_end;
        else if (subscription.cancel_at === item.current_period_end) subscription.cancel_at = null;
      }
      return Response.json(subscription);
    },
    moreItems: [] as (typeof item)[],
  };
  const client = stripeClient(async (method, path, body) => {
    const call = `${method} ${path}`;
    calls.push(call);
    if (method === "GET" && path.startsWith("/v1/invoices/in_change"))
      return Response.json(state.adjustments.get(path.split("/").at(-1)!) ?? {});
    if (path.startsWith("/v1/subscription_schedules")) return state.schedule(path, body);
    switch (call) {
      case "DELETE /v1/customers/cus_org":
        return Response.json({ object: "customer", id: "cus_org", deleted: true });
      case "GET /v1/customers/cus_org":
        await state.beforePreference();
        state.preference = body;
        if (state.reject)
          return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
        return Response.json({
          object: "customer",
          id: "cus_org",
          default_source: state.legacy,
          sources: { object: "list", data: [{ id: "card_attached" }], has_more: false },
          invoice_settings: {
            default_payment_method: state.method
              ? { id: "pm_card", type: state.method, object: "payment_method", customer: "cus_org" }
              : null,
          },
        });
      case "POST /v1/subscriptions": {
        if (state.refuseDirect) {
          if (state.retry) {
            state.retry = false;
            return Response.json({ error: { type: "api_error" } }, { status: 500 });
          }
          return Response.json(
            {
              error: {
                type: "invalid_request_error",
                code: "resource_missing",
                param: "items[0][price]",
              },
            },
            { status: 400 },
          );
        }
        state.request = body;
        metadata.synza_subscription_id = body.get("metadata[synza_subscription_id]") ?? "";
        const response = Response.json(
          state.failInvoice ? { ...subscription, latest_invoice: invoice.id } : subscription,
        );
        await state.beforeReturn();
        return state.lost ? Response.json({ object: "subscription" }) : response;
      }
      case "GET /v1/subscriptions":
        state.lookup = body;
        if (state.ambiguous && !body.has("starting_after"))
          return Response.json({
            object: "list",
            data: [{ ...subscription, id: "sub_duplicate" }],
            has_more: true,
          });
        return Response.json({
          object: "list",
          data: state.hidden ? [] : [subscription],
          has_more: false,
        });
      case "GET /v1/invoices/in_one":
        if (state.failInvoice)
          return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
        return Response.json(invoice);
      case "GET /v1/invoice_payments":
        state.beforeInvoicePayments();
        return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
      case "POST /v1/products":
        return Response.json({ id: "prod_go" });
      case "POST /v1/prices":
        return Response.json({ id: state.price(body) });
      case "POST /v1/customers":
        return Response.json({
          object: "customer",
          id: "cus_org",
          metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
        });
      case "POST /v1/checkout/sessions": {
        if (state.retry) {
          state.retry = false;
          return Response.json({ error: { type: "api_error" } }, { status: 500 });
        }
        if (state.reject)
          return Response.json(
            {
              error: {
                type: "invalid_request_error",
                code: "resource_missing",
                param: state.param,
              },
            },
            { status: 400 },
          );
        session.client_reference_id = body.get("client_reference_id") ?? "";
        subscription.metadata.synza_subscription_id =
          body.get("subscription_data[metadata][synza_subscription_id]") ?? "";
        state.request = body;
        const response = Response.json(session);
        await state.beforeReturn();
        return state.lost ? Response.json({ object: "checkout.session" }) : response;
      }
      case "GET /v1/checkout/sessions":
        if (state.ambiguous && !body.has("starting_after"))
          return Response.json({
            object: "list",
            data: [{ ...session, id: "cs_duplicate" }],
            has_more: true,
          });
        return Response.json({
          object: "list",
          data: state.hidden ? [] : [session],
          has_more: false,
        });
      case "GET /v1/checkout/sessions/cs_one":
        return Response.json(session);
      case "GET /v1/subscription_items/si_one":
        if (state.failItems)
          return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
        return Response.json({ ...item, subscription: subscription.id });
      case "GET /v1/subscription_items":
        if (state.failItems)
          return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
        state.itemPage = body;
        return Response.json({ object: "list", data: state.moreItems, has_more: false });
      case "POST /v1/subscriptions/sub_one":
        return state.update(body);
      case `GET /v1/subscriptions/${subscription.id}`: {
        if (state.failSubscription)
          return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
        const response = Response.json(
          state.failInvoice ? { ...subscription, latest_invoice: invoice.id } : subscription,
        );
        await state.beforeSubscription();
        return response;
      }
      default:
        throw new Error(call);
    }
  });
  const options = {
    plans: [free, go],
    provider: stripeProvider({
      client,
      webhookSecret: secret,
      account: "acct_test",
      livemode: false,
    }),
    approvedReturnOrigins: [origin],
  } as const;
  const pay = () =>
    Object.assign(session, {
      subscription: subscription.id,
      invoice: "in_one",
      status: "complete",
      payment_status: "paid",
    });
  function event(
    type = "checkout.session.completed",
    object: object = session,
    id = `evt_${type}`,
    requestKey?: string,
  ) {
    const payload = JSON.stringify({
      object: "event",
      type,
      id,
      api_version: apiVersion,
      created: 100,
      livemode: false,
      data: { object },
      ...(requestKey && { request: { idempotency_key: requestKey } }),
    });
    const signature = client.webhooks.generateTestHeaderString({ payload, secret });
    return new Request(`${origin}/synza/webhook`, {
      method: "POST",
      headers: { "Stripe-Signature": signature },
      body: payload,
    });
  }
  return {
    options,
    state,
    calls,
    session,
    item,
    subscription,
    pay,
    event,
    invoice,
    intent,
    client,
  };
}

export function simulateReplacement({
  subscription,
  item,
  invoice,
  state,
}: ReturnType<typeof checkout>) {
  const remote = Object.assign(subscription, {
    schedule: null as string | null,
    billing_cycle_anchor: item.current_period_start,
    pending_update: null as null | {
      billing_cycle_anchor: number;
      metadata: typeof subscription.metadata;
      subscription_items: (typeof item)[];
      cancel_at_period_end: null;
    },
    default_payment_method: {
      object: "payment_method",
      type: "card",
      id: "pm_one",
      customer: "cus_org",
    },
  });
  const adjustment = structuredClone(invoice);
  adjustment.id = `in_change${state.adjustments.size}`;
  state.adjustments.set(adjustment.id, adjustment);
  adjustment.billing_reason = "subscription_update";
  adjustment.payments.data[0].invoice = adjustment.id;
  adjustment.status = "open";
  const apply = () => {
    const pending = remote.pending_update!;
    remote.metadata = pending.metadata;
    item.price = pending.subscription_items[0].price;
    remote.billing_cycle_anchor = item.current_period_start = pending.billing_cycle_anchor;
    item.current_period_end += 100;
    if (remote.cancel_at_period_end) remote.cancel_at = item.current_period_end;
    remote.pending_update = null;
    adjustment.status = "paid";
  };
  const renew = state.update;
  state.update = async (body) => {
    if (!body.has("items[0][price]")) return renew(body);
    state.request = body;
    const metadata = { synza_subscription_id: body.get("metadata[synza_subscription_id]")! };
    remote.pending_update = {
      billing_cycle_anchor: item.current_period_start + 10,
      metadata,
      subscription_items: [{ ...item, price: { id: body.get("items[0][price]")! } }],
      cancel_at_period_end: null,
    };
    adjustment.parent.subscription_details.metadata = metadata;
    remote.latest_invoice = adjustment;
    return Response.json(remote);
  };
  return { remote, adjustment, apply };
}

export async function setupPlanChange(offer = plus) {
  const fixture = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const notices: string[] = [];
  const events: BillingEvent[] = [];
  const customerUpdates: { customerId: string; subscriptions: readonly SubscriptionSummary[] }[] =
    [];
  const billing = createSynza({
    ...fixture.options,
    plans: [...fixture.options.plans, offer],
    storage: { type: "host", load: () => ({ jazz, app }) },
    on: {
      "customer.updated": ({ payload }) => {
        customerUpdates.push(payload);
      },
      "*": ({ event }) => {
        events.push(event);
        if (event.name === "customer.updated" || event.name === "invoice.updated")
          notices.push(event.name);
      },
    },
  });
  const close = async () => {
    try {
      await billing.close();
    } finally {
      await jazz.close();
    }
  };
  const { db } = await open();
  async function open() {
    try {
      await billing.syncCatalog();
      await billing.upsertCustomer({ id: "org" });
      return await jazz.createClient();
    } catch (error) {
      await close();
      throw error;
    }
  }
  const links = app.synza_stripe_subscription;
  const subscriptionState = async () => ({
    assignments: await db.all(app.synza_subscription.orderBy("id")),
    grants: await db.all(app.synza_entitlement.orderBy("id")),
    bindings: await db.all(links.orderBy("id")),
    activity: await db.all(app.synza_activity_log.orderBy("id")),
  });

  // @lat: [[stripe#Operation identity and correlation]]
  async function claimInvoice(
    field: "stripeStartInvoiceId" | "stripeReplacementInvoiceId" | "both roles on one binding",
    stripeInvoiceId: string,
  ) {
    const [owner] = await db.all(links);
    if (field === "both roles on one binding") {
      const claim = await db.serializableTransaction((tx) =>
        tx.update(links, owner.id, { stripeReplacementInvoiceId: stripeInvoiceId }),
      );
      await claim.wait();
      return async () => {
        const repair = await db.serializableTransaction((tx) =>
          tx.update(links, owner.id, {
            stripeReplacementInvoiceId: owner.stripeReplacementInvoiceId,
          }),
        );
        await repair.wait();
      };
    }
    const claim = await db.serializableTransaction((tx) =>
      tx.insert(links, {
        stripeCustomerMappingId: owner.stripeCustomerMappingId,
        stripeSubscriptionId: "sub_other",
        paymentRoute: "direct",
        [field]: stripeInvoiceId,
      }),
    );
    await claim.wait();
    return async () => {
      const repair = await db.serializableTransaction((tx) => tx.delete(links, claim.value.id));
      await repair.wait();
    };
  }
  return {
    ...fixture,
    billing,
    jazz,
    observer: db,
    notices,
    events,
    customerUpdates,
    close,
    subscriptionState,
    claimInvoice,
  };
}

export function authorityContext(
  db: JazzDb,
  catalog: Catalog,
  options: ReturnType<typeof checkout>["options"],
) {
  const config = resolveOptions({
    ...options,
    plans: catalog.entries.map((entry) => entry.plan),
    currency: catalog.currency,
    storage: {
      type: "host",
      load: () => {
        throw Error("Authority clients are already connected");
      },
    },
  });
  return createBillingContext(config, catalog, db, app, "test");
}

export { go, origin, input, usage, accepted, checkout };
