import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { upsertCustomer } from "synza/effect";

import {
  checkoutRoute,
  operationMetadataKey,
  productMetadataKey,
  requestMetadataKey,
  versionMetadataKey,
} from "#checkout/purchase.storage.ts";
import { pendingActionChanges } from "#internal/pendingAction.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";
import type { PurchaseRequest as RequestStep } from "#subscription/purchaseAction.model.ts";

import { app } from "./generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "./invoicePaid.fixture.ts";
import { boundary, makeScheduledFreeTransport } from "./scheduledFree.fixture.ts";

const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.void,
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};

// Reuse published paid terms and retain unrelated billing history as an isolation
// guard. This new Customer has no accepted assignment before Checkout completion.
export const seedCheckoutCompleted = Effect.fnUntraced(function* (db: JazzDb) {
  const history = yield* seedInvoicePaid(db);
  const customerId = "checkout-customer";
  const stripeCustomerId = "cus_checkout";
  const subscriptionId = "sub_checkout";
  const checkoutSessionId = "cs_checkout";
  const requestId = crypto.randomUUID();
  const now = new Date(boundary);
  yield* upsertCustomer(db, app, { id: customerId }, provider);
  const customer = (yield* db.all(app.synza_customers.where({ customerId })))[0]!;
  const operation = yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_customer, {
        customerId: customer.id,
        stripeCustomerId,
        recordedAt: now,
        updatedAt: now,
      });
      const operation = yield* tx.insert(app.synza_stripe_subscription, {
        customerId: customer.id,
        planVersionId: history.paidVersionId,
        requestedTransition: "selectPlan",
        requestKey: crypto.randomUUID(),
        requestedPlanId: "paid",
        accountId: "acct_local",
        livemode: false,
        outcome: "unresolved",
        recordedAt: now,
        updatedAt: now,
      });
      const metadata = {
        [operationMetadataKey]: operation.id,
        [versionMetadataKey]: history.paidVersionId,
        [requestMetadataKey]: requestId,
        [productMetadataKey]: history.stripeProductId,
      };
      const request = {
        requestId,
        outcome: "unresolved",
        accountId: "acct_local",
        livemode: false,
        method: "POST",
        route: checkoutRoute,
        apiVersion: stripeApiVersion,
        firstAttemptAt: now,
        senderFinishedAt: now,
        step: undefined,
        targetResourceId: undefined,
        observedResourceId: undefined,
        parameters: {
          mode: "subscription",
          customer: stripeCustomerId,
          currency: "usd",
          allowed_payment_method_types: ["card"],
          adaptive_pricing: { enabled: false },
          allow_promotion_codes: false,
          client_reference_id: operation.id,
          line_items: [{ price: history.stripePriceId, quantity: 1 }],
          success_url: "https://example.test/success",
          cancel_url: "https://example.test/cancel",
          metadata,
          subscription_data: { metadata },
        },
      } satisfies RequestStep;
      yield* tx.update(app.synza_stripe_subscription, operation.id, {
        ...pendingActionChanges({
          ...request,
          recipeVersion: 1,
          senderFinishedAt: now,
        }),
        pendingActionKind: "checkout",
        pendingPriceId: history.stripePriceId,
        pendingProductId: history.stripeProductId,
        pendingSuccessUrl: "https://example.test/success",
        pendingCancelUrl: "https://example.test/cancel",
      });
      return { id: operation.id, metadata, request };
    }),
  );
  const input = {
    kind: "checkoutCompleted",
    eventId: "evt_checkout_completed",
    type: "checkout.session.completed",
    apiVersion: stripeApiVersion,
    accountId: "acct_local",
    livemode: false,
    stripeCustomerId,
    operationId: operation.id,
    planVersionId: history.paidVersionId,
    subscriptionId,
    checkoutSessionId,
    metadataRequestId: requestId,
  } as const;
  return {
    history,
    customerId,
    customerRowId: customer.id,
    stripeCustomerId,
    subscriptionId,
    checkoutSessionId,
    requestId,
    operationId: operation.id,
    planVersionId: history.paidVersionId,
    metadata: operation.metadata,
    request: operation.request,
    input,
  };
});

export function makeCheckoutCompletedTransport(
  seed: Pick<
    Effect.Success<ReturnType<typeof seedCheckoutCompleted>>,
    | "history"
    | "operationId"
    | "stripeCustomerId"
    | "subscriptionId"
    | "checkoutSessionId"
    | "metadata"
  > & {
    request: {
      parameters: Pick<
        Effect.Success<ReturnType<typeof seedCheckoutCompleted>>["request"]["parameters"],
        "success_url" | "cancel_url"
      >;
    };
  },
) {
  const settlement = makeInvoicePaidTransport({
    ...seed.history,
    sourceOperationId: seed.operationId,
    stripeCustomerId: seed.stripeCustomerId,
    subscriptionId: seed.subscriptionId,
    input: {
      ...seed.history.input,
      invoiceId: "in_checkout",
    },
  });
  Object.assign(settlement.subscription.metadata, seed.metadata);
  settlement.subscription.cancel_at_period_end = false;
  settlement.subscription.cancel_at = null;
  Object.assign(settlement.subscription, { latest_invoice: settlement.invoice.id });
  settlement.invoice.billing_reason = "subscription_create";
  const { item } = makeScheduledFreeTransport({
    ...seed.history,
    subscriptionId: seed.subscriptionId,
    stripeCustomerId: seed.stripeCustomerId,
  });
  item.current_period_start = settlement.line.period.start;
  item.current_period_end = settlement.line.period.end;
  const session = {
    id: seed.checkoutSessionId,
    object: "checkout.session",
    mode: "subscription",
    customer: seed.stripeCustomerId,
    subscription: seed.subscriptionId,
    invoice: settlement.invoice.id,
    livemode: false,
    status: "complete",
    payment_status: "paid",
    currency: "usd",
    client_reference_id: seed.operationId,
    metadata: { ...seed.metadata },
    payment_method_types: ["card"],
    success_url: seed.request.parameters.success_url,
    cancel_url: seed.request.parameters.cancel_url,
    url: null,
    expires_at: boundary / 1000 + 1800,
  };
  const requests: Array<{ method: string; path: string }> = [];
  let deleted = false;
  const response = (data: unknown) => {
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
    getClientName: () => "checkout-completed-read-only",
    makeRequest: async (...args) => {
      const [, , path, method] = args;
      // Record every attempt before routing, including forbidden mutations.
      requests.push({ method, path });
      const url = new URL(path, "https://stripe.invalid");
      if (transport.removal) {
        if (url.pathname === `/v1/customers/${seed.stripeCustomerId}`) {
          if (method === "DELETE") {
            await transport.beforeCustomerDelete?.();
            deleted = true;
            settlement.subscription.status = "canceled";
          } else if (method !== "GET") {
            throw new Error(`Unexpected Stripe mutation: ${method} ${path}`);
          }
          return response(
            deleted
              ? { id: seed.stripeCustomerId, object: "customer", deleted: true }
              : { id: seed.stripeCustomerId, object: "customer", livemode: false },
          );
        }
        const lists: Record<string, readonly unknown[]> = {
          "/v1/checkout/sessions": [session],
          "/v1/subscription_schedules": [],
          "/v1/subscriptions": [settlement.subscription],
        };
        if (method === "GET" && lists[url.pathname]) {
          return response({
            object: "list",
            data: lists[url.pathname],
            has_more: false,
            url: url.pathname,
          });
        }
      }
      if (method !== "GET") throw new Error(`Unexpected Stripe mutation: ${method} ${path}`);
      if (url.pathname === `/v1/checkout/sessions/${session.id}`) {
        await transport.beforeSessionRead?.();
        return response(session);
      }
      if (url.pathname === "/v1/subscription_items") {
        return response({
          object: "list",
          data: [item],
          has_more: false,
          url: url.pathname,
        });
      }
      return settlement.httpClient.makeRequest(...args);
    },
  };
  const transport = {
    httpClient,
    session,
    settlement,
    item,
    requests,
    removal: false,
    beforeSessionRead: undefined as (() => Promise<void>) | undefined,
    beforeCustomerDelete: undefined as (() => Promise<void>) | undefined,
  };
  return transport;
}
