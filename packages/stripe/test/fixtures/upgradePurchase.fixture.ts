import { assert } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { feature, plan } from "synza";
import { acceptReadyVersions, billingTransaction, retainCatalogVersions } from "synza/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";

import { app } from "./generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "./invoicePaid.fixture.ts";
import { boundary, scheduledAt, sourceStartsAt } from "./scheduledFree.fixture.ts";

// Real accepted storage facts; Stripe settlement is verified through the HTTP double.
export const seedUpgradePurchase = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedInvoicePaid(db);
  const fresh = feature({ id: "fresh", kind: "metered", unit: "unit" });
  const continued = feature({ id: "continued", kind: "metered", unit: "unit" });
  const versions = yield* retainCatalogVersions(db, app, {
    taxTreatment: "exclusive",
    plans: [
      plan({
        id: "higher",
        group: "main",
        price: { amount: 40, interval: "month" },
        includes: [
          fresh({ limit: 20, reset: "month", replacementPolicy: "fresh" }),
          continued({ limit: 20, reset: "month", replacementPolicy: "continue" }),
        ],
      }),
      plan({
        id: "highest",
        group: "main",
        price: { amount: 60, interval: "month" },
        includes: [
          fresh({ limit: 30, reset: "month", replacementPolicy: "fresh" }),
          continued({ limit: 30, reset: "month", replacementPolicy: "continue" }),
        ],
      }),
    ],
  });
  const target = versions[0]!;
  const now = new Date(scheduledAt);
  const requestKey = crypto.randomUUID();
  const operationId = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_invoice, {
        customerId: seed.customerRowId,
        invoiceId: "in_source",
        currency: "usd",
        createdAt: new Date(sourceStartsAt),
        periodStartAt: new Date(sourceStartsAt),
        periodEndAt: new Date(boundary),
        status: "paid",
        total: 2000n,
        amountPaid: 2000n,
        amountRemaining: 0n,
        recordedAt: now,
        updatedAt: now,
        lineEvidence: [
          {
            lineId: "il_source",
            operationId: seed.sourceOperationId,
            assignmentId: seed.sourceAssignmentId,
            subscriptionId: seed.subscriptionId,
            subscriptionItemId: seed.subscriptionItemId,
            priceId: seed.stripePriceId,
            periodStartsAt: new Date(sourceStartsAt).toISOString(),
            periodEndsAt: new Date(boundary).toISOString(),
            proration: false,
          },
        ],
      });
      yield* tx.insert(app.synza_stripe_product, {
        planId: target.planId,
        planVersionId: target.id,
        stripeProductId: "prod_higher",
        stripePriceId: "price_higher",
        mappingVerifiedAt: now,
        publicationScope: "acct_local:false",
        recordedAt: now,
        updatedAt: now,
      });
      yield* tx.insert(app.synza_stripe_product, {
        planId: "highest",
        planVersionId: versions[1]!.id,
        stripeProductId: "prod_highest",
        stripePriceId: "price_highest",
        mappingVerifiedAt: now,
        publicationScope: "acct_local:false",
        recordedAt: now,
        updatedAt: now,
      });
      const operation = yield* tx.insert(app.synza_stripe_subscription, {
        customerId: seed.customerRowId,
        planVersionId: target.id,
        requestedTransition: "selectPlan",
        requestKey,
        capturedIntent: {
          planId: "higher",
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        },
        outcome: "unresolved",
        sourceAssignmentId: seed.sourceAssignmentId,
        sourceSubscriptionId: seed.subscriptionId,
        recordedAt: now,
        updatedAt: now,
      });
      return operation.id;
    }),
  );
  yield* acceptReadyVersions(db, app, versions, () => Effect.void);
  return {
    ...seed,
    futureOperationId: seed.operationId,
    operationId,
    requestKey,
    targetVersionId: target.id,
    highestVersionId: versions[1]!.id,
  };
});

export type UpgradeSeed = Effect.Success<ReturnType<typeof seedUpgradePurchase>>;

export function makeUpgradeTransport(seed: UpgradeSeed) {
  const source = makeInvoicePaidTransport(seed);
  Object.assign(source.invoice, {
    id: "in_source",
    created: sourceStartsAt / 1000,
    period_start: sourceStartsAt / 1000,
    period_end: boundary / 1000,
    status_transitions: { finalized_at: sourceStartsAt / 1000 },
  });
  Object.assign(source.line, {
    id: "il_source",
    invoice: "in_source",
    period: { start: sourceStartsAt / 1000, end: boundary / 1000 },
  });
  Object.assign(source.payment, { invoice: "in_source" });
  const sourcePrice = structuredClone(source.line.pricing);
  const targetPrice = {
    id: "price_higher",
    object: "price",
    product: "prod_higher",
    active: true,
    livemode: false,
    currency: "usd",
    type: "recurring",
    billing_scheme: "per_unit",
    custom_unit_amount: null,
    created: sourceStartsAt / 1000,
    lookup_key: null,
    metadata: {},
    nickname: null,
    tiers_mode: null,
    transform_quantity: null,
    recurring: {
      interval: "month",
      interval_count: 1,
      usage_type: "licensed",
      meter: null,
      trial_period_days: null,
    },
    unit_amount: 4000,
    unit_amount_decimal: "4000",
    tax_behavior: "exclusive",
  };
  const sourceItem = {
    id: seed.subscriptionItemId,
    object: "subscription_item",
    subscription: seed.subscriptionId,
    quantity: 1,
    billing_thresholds: null,
    created: sourceStartsAt / 1000,
    current_trial: null,
    discounts: [],
    metadata: {},
    tax_rates: null,
    plan: {
      id: seed.stripePriceId,
      object: "plan",
      active: true,
      amount: 2000,
      amount_decimal: "2000",
      billing_scheme: "per_unit",
      created: sourceStartsAt / 1000,
      currency: "usd",
      interval: "month",
      interval_count: 1,
      livemode: false,
      metadata: {},
      meter: null,
      nickname: null,
      product: seed.stripeProductId,
      tiers_mode: null,
      transform_usage: null,
      trial_period_days: null,
      usage_type: "licensed",
    },
    current_period_start: sourceStartsAt / 1000,
    current_period_end: boundary / 1000,
    price: {
      ...targetPrice,
      id: seed.stripePriceId,
      product: seed.stripeProductId,
      unit_amount: 2000,
      unit_amount_decimal: "2000",
    },
  };
  const pendingUpdate = () => ({
    expires_at: boundary / 1000,
    billing_cycle_anchor: null,
    cancel_at_period_end: null,
    discount: null,
    discounts: null,
    metadata: null,
    subscription_items: [{ ...sourceItem, price: targetPrice, quantity: 1 }],
    trial_end: null,
    trial_from_plan: null,
  });
  const subscription = {
    ...source.subscription,
    latest_invoice: "in_source",
    items: { object: "list", data: [sourceItem], has_more: false },
    payment_settings: { payment_method_types: ["card"] },
    pending_update: null as ReturnType<typeof pendingUpdate> | null,
  };
  const originalPrice = structuredClone(sourceItem.price);
  const invoice = {
    ...structuredClone(source.invoice),
    parent: {
      ...source.invoice.parent,
      subscription_details: {
        ...source.invoice.parent.subscription_details,
        metadata: { ...source.invoice.parent.subscription_details.metadata } as Record<
          string,
          string
        >,
      },
    },
    id: "in_upgrade",
    billing_reason: "subscription_update",
    status: "open",
    total: 1355,
    amount_paid: 0,
    amount_remaining: 1355,
    amount_due: 1355,
    hosted_invoice_url: "https://invoice.stripe.test/in_upgrade",
    created: scheduledAt / 1000,
    status_transitions: { finalized_at: scheduledAt / 1000, voided_at: null as number | null },
    period_start: sourceStartsAt / 1000,
    period_end: boundary / 1000,
    payments: { object: "list", data: [], has_more: false },
  };
  const lines = [
    {
      ...structuredClone(source.line),
      id: "il_credit",
      invoice: invoice.id,
      amount: -1355,
      period: { start: scheduledAt / 1000, end: boundary / 1000 },
      parent: {
        type: "subscription_item_details",
        subscription_item_details: {
          subscription: seed.subscriptionId,
          subscription_item: seed.subscriptionItemId,
          proration: true,
          proration_details: {
            credited_items: { invoice: "in_source", invoice_line_items: ["il_source"] },
          },
        },
      },
      pricing: sourcePrice,
    },
    {
      ...structuredClone(source.line),
      id: "il_debit",
      invoice: invoice.id,
      amount: 2710,
      period: { start: scheduledAt / 1000, end: boundary / 1000 },
      parent: {
        type: "subscription_item_details",
        subscription_item_details: {
          subscription: seed.subscriptionId,
          subscription_item: seed.subscriptionItemId,
          proration: true,
          proration_details: { credited_items: null },
        },
      },
      pricing: {
        type: "price_details",
        price_details: { price: "price_higher", product: "prod_higher" },
        unit_amount_decimal: "4000",
      },
    },
  ];
  const payment = {
    ...source.payment,
    id: "inpay_upgrade",
    invoice: invoice.id,
    status: "open",
    amount_paid: null as number | null,
    amount_requested: 1355,
    payment: { type: "charge", charge: "ch_upgrade" },
  };
  const schedule = {
    id: "sched_upgrade_source",
    object: "subscription_schedule",
    customer: seed.stripeCustomerId,
    livemode: false,
    subscription: seed.subscriptionId as string | null,
    released_subscription: null as string | null,
    status: "active",
    end_behavior: "release",
    phases: [],
    current_phase: { start_date: sourceStartsAt / 1000, end_date: boundary / 1000 },
    released_at: null as number | null,
    canceled_at: null,
    completed_at: null,
    metadata: {},
  };
  const charge = {
    id: "ch_upgrade",
    object: "charge",
    payment_intent: null,
    customer: seed.stripeCustomerId,
    currency: "usd",
    livemode: false,
    status: "succeeded",
    paid: true,
    captured: true,
    refunded: false,
    disputed: false,
    amount: 1355,
    amount_captured: 1355,
    amount_refunded: 0,
    payment_method_details: { type: "card" },
  };
  const requests: Array<{
    method: string;
    path: string;
    body: URLSearchParams;
    idempotencyKey: string | undefined;
  }> = [];
  const prior = new Map<
    string,
    {
      invoice: typeof invoice;
      lines: typeof lines;
      payment: typeof payment;
      charge: typeof charge;
    }
  >();
  const higherPrice = structuredClone(targetPrice);
  let invoiceCreated = false;
  const list = (data: readonly unknown[]) => ({ object: "list", data, has_more: false });
  const reply = (data: unknown): Stripe.HttpClientResponse => {
    const snapshot = structuredClone(data);
    return {
      getStatusCode: () => 200,
      getHeaders: () => ({}),
      getRawResponse: () => snapshot,
      toJSON: async () => snapshot,
      toStream: () => {
        throw new Error("Unexpected stream.");
      },
    };
  };
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "upgrade-local",
    makeRequest: async (...args) => {
      const [, , path, method, headers, requestData] = args;
      const body = new URLSearchParams(typeof requestData === "string" ? requestData : "");
      const headerValue = Object.entries(headers).find(
        ([key]) => key.toLowerCase() === "idempotency-key",
      )?.[1];
      const idempotencyKey = typeof headerValue === "string" ? headerValue : undefined;
      requests.push({ method, path, body, idempotencyKey });
      const url = new URL(path, "https://stripe.invalid");
      if (method !== "GET") await transport.beforeMutation?.(url.pathname, body);
      if (
        method === "POST" &&
        url.pathname === `/v1/subscription_schedules/${schedule.id}/release`
      ) {
        schedule.status = "released";
        schedule.subscription = null;
        schedule.released_subscription = seed.subscriptionId;
        schedule.released_at = scheduledAt / 1000;
        subscription.schedule = null;
        return reply(schedule);
      }
      if (method === "POST" && url.pathname === `/v1/subscriptions/${seed.subscriptionId}`) {
        const sourceMetadata = { ...subscription.metadata };
        const metadata = Object.fromEntries(
          [...body].flatMap(([key, value]) => {
            const match = /^metadata\[(.+)\]$/.exec(key);
            return match ? [[match[1]!, value]] : [];
          }),
        );
        const metadataKeys = [
          "metadata[synza_operation_id]",
          "metadata[synza_plan_version_id]",
          "metadata[synza_request_id]",
          "metadata[synza_transition_step]",
        ];
        if (body.get("payment_behavior") === "pending_if_incomplete") {
          assert.sameMembers(
            [...body.keys()],
            [
              ...metadataKeys,
              "payment_behavior",
              "proration_behavior",
              "billing_cycle_anchor[type]",
              "proration_date",
              "items[0][id]",
              "items[0][price]",
              "items[0][quantity]",
            ],
          );
          assert.strictEqual(metadata.synza_transition_step, "upgrade");
        } else if (body.has("payment_settings[payment_method_types][0]")) {
          assert.sameMembers(
            [...body.keys()],
            [...metadataKeys, "payment_settings[payment_method_types][0]"],
          );
          assert.strictEqual(metadata.synza_transition_step, "configureCardCollection");
          assert.strictEqual(body.get("payment_settings[payment_method_types][0]"), "card");
          subscription.payment_settings.payment_method_types = ["card"];
        } else {
          assert.sameMembers([...body.keys()], [...metadataKeys, "cancel_at_period_end"]);
          assert.strictEqual(metadata.synza_transition_step, "clearCancellation");
          assert.strictEqual(body.get("cancel_at_period_end"), "false");
        }
        Object.assign(subscription.metadata, metadata);
        if (body.get("cancel_at_period_end") === "false") {
          subscription.cancel_at_period_end = false;
          subscription.cancel_at = null;
        }
        if (body.get("payment_behavior") === "pending_if_incomplete") {
          assert.strictEqual(body.get("payment_behavior"), "pending_if_incomplete");
          assert.strictEqual(body.get("proration_behavior"), "always_invoice");
          assert.strictEqual(body.get("billing_cycle_anchor[type]"), "unchanged");
          const prorationDate = Number(body.get("proration_date"));
          assert.isTrue(Number.isSafeInteger(prorationDate));
          assert.strictEqual(prorationDate, lines[0]!.period.start);
          assert.isAtLeast(prorationDate, sourceItem.current_period_start);
          assert.isBelow(prorationDate, sourceItem.current_period_end);
          assert.strictEqual(body.get("items[0][id]"), seed.subscriptionItemId);
          assert.strictEqual(body.get("items[0][price]"), targetPrice.id);
          assert.strictEqual(body.get("items[0][quantity]"), "1");
          assert.sameMembers(
            [...body.keys()].filter((key) => key.startsWith("items[")),
            ["items[0][id]", "items[0][price]", "items[0][quantity]"],
          );
          invoice.parent.subscription_details.metadata =
            transport.invoiceMetadataMode === "target" ? { ...metadata } : sourceMetadata;
          subscription.latest_invoice = invoice.id;
          invoiceCreated = true;
          subscription.pending_update = pendingUpdate();
          if (transport.acceptImmediately) {
            transport.pay();
            transport.apply();
          }
          await transport.afterUpgrade?.();
        }
        return reply(subscription);
      }
      if (method !== "GET") throw new Error(`Forbidden Stripe mutation: ${method} ${path}`);
      if (url.pathname === `/v1/subscription_schedules/${schedule.id}`) return reply(schedule);
      if (url.pathname === `/v1/subscriptions/${seed.subscriptionId}`) return reply(subscription);
      if (url.pathname === "/v1/subscription_items") return reply(list(subscription.items.data));
      if (url.pathname === "/v1/prices/price_higher") return reply(higherPrice);
      if (url.pathname === "/v1/prices/price_highest") return reply(targetPrice);
      if (url.pathname === `/v1/prices/${seed.stripePriceId}`) return reply(originalPrice);
      if (url.pathname === "/v1/invoices")
        return reply(
          list([
            source.invoice,
            ...[...prior.values()].map((value) => value.invoice),
            ...(invoiceCreated ? [invoice] : []),
            ...transport.additionalInvoices,
          ]),
        );
      const additional = transport.additionalInvoices.find(
        (value) => url.pathname === `/v1/invoices/${value.id}`,
      );
      if (additional) return reply(additional);
      if (url.pathname === `/v1/invoices/${invoice.id}`) {
        await transport.beforeInvoiceRead?.();
        return reply(invoice);
      }
      if (url.pathname === `/v1/invoices/${invoice.id}/lines`) return reply(list(lines));
      if (url.pathname === "/v1/invoice_payments") {
        const previous = prior.get(url.searchParams.get("invoice") ?? "");
        if (previous) return reply(list([previous.payment]));
        return reply(
          list(url.searchParams.get("invoice") === invoice.id ? [payment] : [source.payment]),
        );
      }
      for (const value of prior.values()) {
        if (url.pathname === `/v1/invoices/${value.invoice.id}`) return reply(value.invoice);
        if (url.pathname === `/v1/invoices/${value.invoice.id}/lines`)
          return reply(list(value.lines));
        if (url.pathname === `/v1/charges/${value.charge.id}`) return reply(value.charge);
      }
      if (url.pathname === `/v1/charges/${charge.id}`) return reply(charge);
      if (url.pathname === "/v1/invoices/in_source") return reply(source.invoice);
      if (url.pathname === "/v1/invoices/in_source/lines") return reply(list([source.line]));
      return source.httpClient.makeRequest(...args);
    },
  };
  const transport = {
    httpClient,
    requests,
    subscription,
    invoice,
    additionalInvoices: [] as (typeof invoice)[],
    lines,
    payment,
    source,
    schedule,
    nextTargetPrice: targetPrice,
    acceptImmediately: false,
    invoiceMetadataMode: "source" as "source" | "target",
    afterUpgrade: undefined as (() => Promise<void>) | undefined,
    beforeInvoiceRead: undefined as (() => Promise<void>) | undefined,
    beforeMutation: undefined as
      | ((path: string, body: URLSearchParams) => Promise<void>)
      | undefined,
    pay() {
      invoice.status = "paid";
      invoice.amount_paid = invoice.total;
      invoice.amount_remaining = 0;
      payment.status = "paid";
      payment.amount_paid = invoice.total;
    },
    apply() {
      sourceItem.price = { ...targetPrice };
      subscription.pending_update = null;
    },
    prepareNext() {
      prior.set(invoice.id, structuredClone({ invoice, lines, payment, charge }));
      const sourceInvoiceId = invoice.id;
      invoiceCreated = false;
      Object.assign(targetPrice, {
        id: "price_highest",
        product: "prod_highest",
        unit_amount: 6000,
        unit_amount_decimal: "6000",
      });
      invoice.id = "in_upgrade_2";
      invoice.status = "open";
      invoice.amount_paid = 0;
      invoice.amount_remaining = invoice.total;
      lines[0]!.id = "il_credit_2";
      lines[0]!.invoice = invoice.id;
      lines[0]!.amount = -2710;
      lines[0]!.pricing = {
        type: "price_details",
        price_details: { price: higherPrice.id, product: higherPrice.product },
        unit_amount_decimal: "4000",
      };
      lines[0]!.parent.subscription_item_details.proration_details.credited_items = {
        invoice: sourceInvoiceId,
        invoice_line_items: ["il_debit"],
      };
      lines[1]!.id = "il_debit_2";
      lines[1]!.invoice = invoice.id;
      lines[1]!.amount = 4065;
      lines[1]!.pricing = {
        type: "price_details",
        price_details: { price: targetPrice.id, product: targetPrice.product },
        unit_amount_decimal: "6000",
      };
      payment.id = "inpay_upgrade_2";
      payment.invoice = invoice.id;
      payment.status = "open";
      payment.amount_paid = null;
      payment.payment.charge = "ch_upgrade_2";
      charge.id = "ch_upgrade_2";
    },
    get mutations() {
      return requests.filter((request) => request.method !== "GET");
    },
    get upgrades() {
      return requests.filter(
        (request) => request.body.get("payment_behavior") === "pending_if_incomplete",
      );
    },
  };
  return transport;
}

export function upgradeInput(
  seed: UpgradeSeed,
  transport: ReturnType<typeof makeUpgradeTransport>,
) {
  const metadata = { ...transport.invoice.parent.subscription_details.metadata };
  return {
    version: 1 as const,
    kind: "upgrade" as const,
    webhookIdentities: {
      eventId: crypto.randomUUID(),
      type: "invoice.paid" as const,
      apiVersion: stripeApiVersion,
      accountId: "acct_local",
      livemode: false,
      stripeCustomerId: seed.stripeCustomerId,
      subscriptionId: seed.subscriptionId,
    },
    requestKey: metadata.synza_request_id ?? null,
    invoiceId: transport.invoice.id,
    metadata,
    lines: transport.lines.map((line) => ({
      subscriptionItemId: seed.subscriptionItemId,
      proration: true,
      periodStartsAt: line.period.start,
      periodEndsAt: line.period.end,
    })),
  } satisfies Extract<WebhookProcessingInput, { kind: "upgrade" }>;
}
