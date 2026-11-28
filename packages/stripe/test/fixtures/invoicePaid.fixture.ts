import { assert } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";
import { stripeApiVersion } from "../../src/internal/stripeRequest.ts";
import { operationMetadataKey, versionMetadataKey } from "../../src/checkout/purchase.storage.ts";
import type { WebhookProcessingInput } from "../../src/webhook/processing.schema.ts";
import type { billingState } from "./billing.fixture.ts";
import {
  boundary,
  makeScheduledFreeTransport,
  seedScheduledFree,
} from "./scheduledFree.fixture.ts";

export const renewalEndsAt = Date.parse("2026-03-10T00:00:00.000Z");

export function assertRenewedAllowances(
  before: Effect.Success<ReturnType<typeof billingState>>,
  after: Effect.Success<ReturnType<typeof billingState>>,
  seed: Effect.Success<ReturnType<typeof seedInvoicePaid>>,
) {
  const renewed = after.entitlements.filter(
    (row) => row.subscriptionId === seed.sourceAssignmentId,
  );
  const features = new Map(after.features.map((row) => [row.id, row.featureId]));
  assert.sameMembers(
    renewed.map((row) => features.get(row.featureId)),
    ["continued", "fresh"],
  );
  // @lat: [[allowances#Renewal]]
  // Each eligible reset earns the full allocation, including after lost confirmation.
  for (const row of renewed) {
    assert.strictEqual(row.limit, 10n);
    assert.strictEqual(row.periodOrdinal, 1n);
    assert.strictEqual(row.baseConsumed, 0n);
    // @lat: [[allowances#Renewal boundaries]]
    // Renewal preserves prior accounting evidence and accepted report deductions.
    const prior = before.entitlements.find((value) => value.id === row.id)!;
    assert.isAbove(prior.accountingEvents.length, 0);
    for (const event of prior.accountingEvents) assert.deepInclude(row.accountingEvents, event);
  }
  assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
  const future = before.entitlements.filter(
    (row) => row.subscriptionId === seed.targetAssignmentId,
  );
  // The unactivated future target has no Allowances to renew.
  assert.deepStrictEqual(future, []);
  assert.deepStrictEqual(
    after.entitlements.filter((row) => row.subscriptionId === seed.targetAssignmentId),
    future,
  );
}

// Reuse native accepted source and allowance history. The future Free target
// remains unactivated; renewal must not select it or rewrite its operation.
export const seedInvoicePaid = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedScheduledFree(db);
  return {
    ...seed,
    input: {
      version: 1 as const,
      kind: "invoicePaid" as const,
      webhookIdentities: {
        eventId: "evt_invoice_paid",
        type: "invoice.paid" as const,
        apiVersion: stripeApiVersion,
        accountId: "acct_local",
        livemode: false,
        subscriptionId: seed.subscriptionId,
        stripeCustomerId: seed.stripeCustomerId,
        operationId: seed.sourceOperationId,
        planVersionId: seed.paidVersionId,
      },
      invoiceId: "in_renewal",
      lines: [
        {
          subscriptionItemId: seed.subscriptionItemId,
          periodStartsAt: boundary / 1000,
          periodEndsAt: renewalEndsAt / 1000,
        },
      ] as const,
    } satisfies WebhookProcessingInput,
  };
});

export function makeInvoicePaidTransport(seed: Effect.Success<ReturnType<typeof seedInvoicePaid>>) {
  const current = makeScheduledFreeTransport(seed);
  // Current metadata is deliberately a different operation. Historical invoice
  // metadata, not this mutable observation, owns renewal attribution.
  const subscription = current.subscription;
  const price = current.item.price;
  const metadata = {
    [operationMetadataKey]: seed.sourceOperationId,
    [versionMetadataKey]: seed.paidVersionId,
  };
  const invoice = {
    id: seed.input.invoiceId,
    object: "invoice",
    customer: seed.stripeCustomerId,
    livemode: false,
    currency: "usd",
    parent: {
      type: "subscription_details",
      subscription_details: {
        subscription: seed.subscriptionId,
        metadata,
      },
    },
    billing_reason: "subscription_cycle",
    status: "paid",
    status_transitions: { finalized_at: boundary / 1000 },
    amount_remaining: 0,
    amount_paid_off_stripe: 0,
    amount_overpaid: 0,
    amount_shipping: 0,
    shipping_cost: null,
    from_invoice: null,
    latest_revision: null,
    automatic_tax: { enabled: false },
    total: 2000,
    amount_paid: 2000,
    amount_due: 2000,
    discounts: [],
    starting_balance: 0,
    ending_balance: 0,
    pre_payment_credit_notes_amount: 0,
    post_payment_credit_notes_amount: 0,
    number: "RENEWAL",
    description: null,
    hosted_invoice_url: null,
    created: boundary / 1000,
    period_start: boundary / 1000,
    period_end: renewalEndsAt / 1000,
  };
  const line = {
    id: "il_renewal",
    object: "line_item",
    invoice: invoice.id,
    livemode: false,
    currency: "usd",
    quantity: 1,
    parent: {
      type: "subscription_item_details",
      subscription_item_details: {
        subscription: seed.subscriptionId,
        subscription_item: seed.subscriptionItemId,
        proration: false,
      },
    },
    period: { start: boundary / 1000, end: renewalEndsAt / 1000 },
    pricing: {
      type: "price_details",
      price_details: {
        price: seed.stripePriceId,
        product: seed.stripeProductId,
      },
      unit_amount_decimal: "2000",
    },
    amount: 2000,
    discounts: [],
  };
  const payment = {
    id: "inpay_renewal",
    object: "invoice_payment",
    invoice: invoice.id,
    currency: "usd",
    livemode: false,
    status: "paid",
    amount_paid: 2000,
    amount_requested: 2000,
    payment: { type: "charge", charge: "ch_renewal" },
  };
  const charge = {
    id: "ch_renewal",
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
    amount: 2000,
    amount_captured: 2000,
    amount_refunded: 0,
    payment_method_details: { type: "card" },
  };
  const requests: Array<{ method: string; path: string }> = [];
  const list = (data: readonly unknown[], path: string) => ({
    object: "list",
    data,
    has_more: false,
    url: path,
  });
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "invoice-paid-read-only",
    makeRequest: async (_host, _port, path, method) => {
      requests.push({ method, path });
      if (method !== "GET") throw new Error(`Unexpected Stripe mutation: ${method} ${path}`);
      const url = new URL(path, "https://stripe.invalid");
      let data: unknown;
      if (url.pathname === "/v1/account") data = { id: "acct_local", object: "account" };
      else if (url.pathname === "/v1/balance") data = { object: "balance", livemode: false };
      else if (url.pathname === `/v1/subscriptions/${seed.subscriptionId}`) data = subscription;
      else if (url.pathname === `/v1/prices/${seed.stripePriceId}`) data = price;
      else if (url.pathname === `/v1/invoices/${invoice.id}`) {
        await transport.beforeInvoiceRead?.();
        data = invoice;
      } else if (url.pathname === `/v1/invoices/${invoice.id}/lines`)
        data = list([line], url.pathname);
      else if (
        url.pathname === `/v1/customers/${seed.stripeCustomerId}/balance_transactions` ||
        url.pathname === "/v1/credit_notes"
      )
        data = list([], url.pathname);
      else if (url.pathname === "/v1/invoice_payments") {
        assert.strictEqual(url.searchParams.get("invoice"), invoice.id);
        data = list([payment], url.pathname);
      } else if (url.pathname === "/v1/charges/ch_renewal") data = charge;
      else throw new Error(`Unexpected Stripe read: ${path}`);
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
    },
  };
  const transport = {
    httpClient,
    invoice,
    line,
    payment,
    subscription,
    requests,
    beforeInvoiceRead: undefined as (() => Promise<void>) | undefined,
  };
  return transport;
}
