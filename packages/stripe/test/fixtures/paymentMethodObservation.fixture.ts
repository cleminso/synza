import { assert } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { app } from "./generatedHost/jazz.generated.ts";
import { seedInvoicePaid } from "./invoicePaid.fixture.ts";

// Native Jazz fixture with read-only HTTP responses, not live Stripe evidence.
export const paymentObservationFixture = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedInvoicePaid(db);
  const paymentMethod: Record<string, unknown> = {
    id: "pm_saved",
    object: "payment_method",
    customer: seed.stripeCustomerId,
    livemode: false,
    type: "card",
    card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2035 },
  };
  const requests: Array<{ method: string; path: string }> = [];
  const transport = {
    paymentMethod,
    requests,
    beforeRead: undefined as (() => Promise<void>) | undefined,
  };
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "payment-observation-read-only",
    makeRequest: async (_host, _port, path, method) => {
      requests.push({ method, path });
      assert.strictEqual(method, "GET");
      const pathname = new URL(path, "https://stripe.invalid").pathname;
      let value: unknown;
      if (pathname === "/v1/account") value = { id: "acct_local", object: "account" };
      else if (pathname === "/v1/balance") value = { object: "balance", livemode: false };
      else {
        assert.strictEqual(pathname, "/v1/payment_methods/pm_saved");
        value = paymentMethod;
      }
      const snapshot = structuredClone(value);
      if (pathname === "/v1/payment_methods/pm_saved") await transport.beforeRead?.();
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
      ...webhookIdentities,
      kind: "paymentMethod" as const,
      paymentMethodId: "pm_saved",
      eventId,
      type: detached ? ("payment_method.detached" as const) : ("payment_method.updated" as const),
      stripeCustomerId: detached ? null : seed.stripeCustomerId,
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
