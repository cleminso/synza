import { assert } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, type JazzDb } from "jazz-tools/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { prepareStripeBilling, type StripeBillingOptions } from "#setup/stripe.runtime.ts";
import { buildPurchaseRequest } from "#subscription/purchaseAction.model.ts";
import { startSynzaOperations } from "#test/synza/createSynza.ts";
import type { SynzaContext } from "#test/synza/synza.binding.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";

import { app } from "./generatedHost/jazz.generated.ts";
import permissions from "./generatedHost/jazz.permissions.json" with { type: "json" };

// Initialized database fixtures exercise the same assembly as public creation.
export const startStripeBilling = (
  options: StripeBillingOptions & {
    readonly tables: SynzaContext["tables"];
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
) =>
  startSynzaOperations({
    context: { db: options.db, tables: options.tables },
    prepare: prepareStripeBilling(options),
    on: options.on,
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: options.approvedReturnOrigins,
  });

export const emptyWebhookWork = {
  stripeCustomerId: null,
  subscriptionId: null,
  operationId: null,
  planVersionId: null,
  checkoutSessionId: null,
  invoiceId: null,
  paymentMethodId: null,
  requestKey: null,
  metadataRequestId: null,
  scheduleId: null,
  releasedSubscriptionId: null,
  observePaymentDefault: null,
} as const;

export function assertCompactedWebhookWork(row: {
  readonly type: string;
  readonly invoiceId: string | null;
  readonly paymentMethodId: string | null;
}) {
  for (const field of Object.keys(emptyWebhookWork)) {
    if (field === "invoiceId" && row.type === "invoice.deleted") {
      assert.isNotEmpty(row.invoiceId);
    } else if (field === "paymentMethodId" && row.type === "payment_method.detached") {
      assert.isNotEmpty(row.paymentMethodId);
    } else {
      assert.isNull(Reflect.get(row, field), `Processed work must clear ${field}.`);
    }
  }
}

// Trusted recovery input only; these tests do not verify HTTP signatures.
export const processingInput = {
  kind: "lifecycle",
  observePaymentDefault: null,
  eventId: "evt_subscription_updated",
  type: "customer.subscription.updated",
  apiVersion: stripeApiVersion,
  accountId: "acct_local",
  livemode: false,
  subscriptionId: "sub_local",
  stripeCustomerId: "cus_local",
  operationId: "00000000-0000-4000-8000-000000000001",
  planVersionId: "00000000-0000-4000-8000-000000000002",
} as const satisfies WebhookProcessingInput;

export const openWebhookStore = Effect.fnUntraced(function* () {
  // Register close before readiness. Owning Jazz layers suppress close failures.
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  return Jazz.fromDb(backend.db);
});

export const billingState = Effect.fnUntraced(function* (db: Pick<JazzDb, "all">) {
  const products = yield* db.all(app.synza_products.orderBy("id"));
  const stripeCustomers = yield* db.all(app.synza_stripe_customer.orderBy("id"));
  const operations = yield* db.all(app.synza_stripe_subscription.orderBy("id"));
  const stripeSubscriptions = yield* Effect.forEach(operations, (operation) =>
    buildPurchaseRequest(
      operation,
      products.find((version) => version.id === operation.planVersionId),
      stripeCustomers.find((row) => row.customerId === operation.customerId)?.stripeCustomerId ??
        undefined,
    ).pipe(
      // Invalid-fixture tests still inspect the unchanged raw native columns.
      Effect.orElseSucceed(() => undefined),
      Effect.map((action) => ({ ...operation, action })),
    ),
  );
  return {
    customers: yield* db.all(app.synza_customers.orderBy("id")),
    features: yield* db.all(app.synza_features.orderBy("id")),
    products,
    productFeatures: yield* db.all(app.synza_product_features.orderBy("id")),
    subscriptions: yield* db.all(app.synza_subscriptions.orderBy("id")),
    entitlements: yield* db.all(app.synza_entitlements.orderBy("id")),
    reportReceipts: yield* db.all(app.synza_report_receipts.orderBy("id")),
    stripeCustomers,
    stripeSubscriptions,
    stripeInvoices: yield* db.all(
      app.synza_stripe_invoice.includeDeleted().select("*", "$deletedAt").orderBy("id"),
    ),
    paymentMethods: yield* db.all(app.synza_stripe_payment_method.orderBy("id")),
    stripeProducts: yield* db.all(app.synza_stripe_product.orderBy("id")),
    webhookEvents: yield* db.all(app.synza_stripe_webhook_event.orderBy("id")),
  };
});
