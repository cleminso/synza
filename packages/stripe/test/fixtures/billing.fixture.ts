import { assert } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, type JazzDb, type JazzTransaction } from "jazz-tools/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { prepareStripeBilling, type StripeBillingOptions } from "#setup/stripe.runtime.ts";
import { readPurchaseRequest } from "#subscription/paidTransition.storage.ts";
import { readPurchaseOperations } from "#subscription/purchaseReader.storage.ts";
import { startSynzaOperations } from "#test/synza/createSynza.ts";
import type { SynzaContext } from "#test/synza/synza.binding.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";

import { app } from "./generatedHost/jazz.generated.ts";
import type {
  SynzaStripeSubscriptionInsert,
  SynzaPurchaseInsert,
} from "./generatedHost/jazz.generated.ts";
import permissions from "./generatedHost/jazz.permissions.json" with { type: "json" };

export const insertPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  purchase: SynzaPurchaseInsert,
  extension: Omit<SynzaStripeSubscriptionInsert, "purchaseId">,
) {
  const row = yield* tx.insert(app.synza_purchases, purchase);
  const stripe = yield* tx.insert(app.synza_stripe_subscription, {
    ...extension,
    purchaseId: row.id,
  });
  return { ...row, stripeId: stripe.id };
});

export const readStripePurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  purchaseId: string,
) {
  const rows = yield* tx.all(app.synza_stripe_subscription.where({ purchaseId }));
  assert.lengthOf(rows, 1);
  return rows[0]!;
});

export const updateStripePurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  purchaseId: string,
  patch: Partial<SynzaStripeSubscriptionInsert>,
) {
  const extension = yield* readStripePurchase(tx, purchaseId);
  yield* tx.update(app.synza_stripe_subscription, extension.id, patch);
});

export const deletePurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  purchaseId: string,
) {
  const extensions = yield* tx.all(app.synza_stripe_subscription.where({ purchaseId }));
  for (const extension of extensions) yield* tx.delete(app.synza_stripe_subscription, extension.id);
  yield* tx.delete(app.synza_purchases, purchaseId);
});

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
  workKind: null,
  stripeCustomerId: null,
  subscriptionId: null,
  operationId: null,
  planVersionId: null,
  metadataRequestId: null,
  requestKey: null,
  scheduleId: null,
  releasedSubscriptionId: null,
  checkoutSessionId: null,
} as const;

export function assertCompactedWebhookWork(
  row: {
    readonly type: string;
    readonly invoiceId: string | null;
    readonly paymentMethodId: string | null;
  } & { readonly [Key in keyof typeof emptyWebhookWork]: unknown },
) {
  for (const key of Object.keys(emptyWebhookWork) as Array<keyof typeof emptyWebhookWork>)
    assert.isNull(row[key], `Processed work must clear ${key}.`);
  if (row.type === "invoice.deleted") assert.isNotEmpty(row.invoiceId);
  else assert.isNull(row.invoiceId);
  if (row.type === "payment_method.detached") assert.isNotEmpty(row.paymentMethodId);
  else assert.isNull(row.paymentMethodId);
}

// Trusted recovery input only; these tests do not verify HTTP signatures.
export const processingInput = {
  kind: "lifecycle",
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

export const billingState = Effect.fnUntraced(function* (
  db: Pick<JazzDb, "all" | "serializableTransaction">,
) {
  const products = yield* db.all(app.synza_products.orderBy("id"));
  const stripeCustomers = yield* db.all(app.synza_stripe_customer.orderBy("id"));
  const purchases = yield* db.all(app.synza_purchases.orderBy("id"));
  const stripePurchaseExtensions = yield* db.all(app.synza_stripe_subscription.orderBy("id"));
  const customerIds = [...new Set(purchases.map((purchase) => purchase.customerId))];
  const operations = (yield* Effect.forEach(customerIds, (customerId) =>
    db
      .serializableTransaction((tx) => readPurchaseOperations(tx, app, { customerId }))
      .pipe(
        // Malformed fixtures remain inspectable through the native rows below.
        Effect.orElseSucceed(() => []),
      ),
  ))
    .flat()
    .sort((left, right) => left.id.localeCompare(right.id));
  const stripeSubscriptions = yield* Effect.forEach(operations, (operation) =>
    db
      .serializableTransaction((tx) => readPurchaseRequest(tx, app, operation))
      .pipe(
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
    purchases,
    stripePurchaseExtensions,
    stripeInvoices: yield* db.all(
      app.synza_stripe_invoice.includeDeleted().select("*", "$deletedAt").orderBy("id"),
    ),
    paymentMethods: yield* db.all(app.synza_stripe_payment_method.orderBy("id")),
    stripeProducts: yield* db.all(app.synza_stripe_product.orderBy("id")),
    webhookEvents: yield* db.all(app.synza_stripe_webhook_event.orderBy("id")),
  };
});
