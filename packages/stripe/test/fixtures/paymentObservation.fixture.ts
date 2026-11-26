import { assert } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";
import { stripeApiVersion } from "../../src/internal/stripeRequest.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveWebhookEvent.ts";
import type { WebhookProcessingInput } from "../../src/webhook/webhook.ts";
import { claimWebhookEvent } from "../../src/webhook/webhookAttempts.ts";
import { app } from "./generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "./invoicePaid.fixture.ts";

// Native Jazz fixture with read-only HTTP responses, not live Stripe evidence.
export const paymentObservationFixture = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedInvoicePaid(db);
  const existing = makeInvoicePaidTransport(seed);
  const paymentMethod: Record<string, unknown> = {
    id: "pm_saved",
    object: "payment_method",
    customer: seed.stripeCustomerId,
    livemode: false,
    type: "card",
    card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2035 },
  };
  const customer: Record<string, unknown> = {
    id: seed.stripeCustomerId,
    object: "customer",
    livemode: false,
    email: "provider@example.test",
    name: "Provider profile",
    metadata: { provider: "not authoritative" },
    invoice_settings: { default_payment_method: "pm_saved" },
  };
  const subscription = {
    ...existing.subscription,
    default_payment_method: "pm_saved" as string | { id: string } | null,
  };
  const requests: Array<{ method: string; path: string }> = [];
  const transport = {
    paymentMethod,
    customer,
    subscription,
    requests,
    beforeRead: undefined as (() => Promise<void>) | undefined,
  };
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "payment-observation-read-only",
    makeRequest: async (host, port, path, method, headers, data, protocol, timeout) => {
      requests.push({ method, path });
      assert.strictEqual(method, "GET");
      const pathname = new URL(path, "https://stripe.invalid").pathname;
      let value: unknown;
      if (pathname === "/v1/payment_methods/pm_saved") value = paymentMethod;
      else if (pathname === `/v1/customers/${seed.stripeCustomerId}`) value = customer;
      else if (pathname === `/v1/subscriptions/${seed.subscriptionId}`) value = subscription;
      else
        return existing.httpClient.makeRequest(
          host,
          port,
          path,
          method,
          headers,
          data,
          protocol,
          timeout,
        );
      const snapshot = structuredClone(value);
      await transport.beforeRead?.();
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
  const webhookIdentities = {
    apiVersion: stripeApiVersion,
    accountId: "acct_local",
    livemode: false,
    stripeCustomerId: seed.stripeCustomerId,
  } as const;
  return {
    seed,
    transport,
    options: {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient, maxNetworkRetries: 0 },
    },
    paymentInput: (eventId: string, detached = false) => ({
      version: 1 as const,
      kind: "paymentMethod" as const,
      paymentMethodId: "pm_saved",
      detached,
      webhookIdentities: {
        ...webhookIdentities,
        eventId,
        type: detached ? ("payment_method.detached" as const) : ("payment_method.updated" as const),
        stripeCustomerId: detached ? null : seed.stripeCustomerId,
      },
    }),
    defaultInput: (eventId: string, resource: "customer" | "subscription") => ({
      version: 1 as const,
      kind: "paymentDefault" as const,
      resource,
      subscriptionId: resource === "subscription" ? seed.subscriptionId : null,
      webhookIdentities: {
        ...webhookIdentities,
        eventId,
        type:
          resource === "customer"
            ? ("customer.updated" as const)
            : ("customer.subscription.updated" as const),
      },
    }),
  };
});

export const receivePaymentClaim = Effect.fnUntraced(function* (
  db: JazzDb,
  input: WebhookProcessingInput,
) {
  const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
  const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
  assert.isNotNull(claim);
  return claim!;
});
