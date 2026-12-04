import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import { afterEach, describe, expect, it } from "vitest";

import { billingTransaction } from "synza/jazz";

import { consumeInvoiceObservation } from "../../src/invoices/observations.ts";
import { app } from "../../src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../src/jazz/managed-app/jazz.permissions.json" with { type: "json" };
import { consumePaymentMethodObservation } from "../../src/payment-methods/observations.ts";
import { stripeApiVersion } from "../../src/provider/requestPolicy.ts";
import { claimWebhookEvent } from "../../src/webhooks/inbox.ts";
import { receiveWebhookEvent } from "../../src/webhooks/receipt.ts";

const opened: ReturnType<typeof createJazz>[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((jazz) => jazz.close()));
});

describe("terminal saved-method observation", () => {
  it("completes an ownerless detachment without creating customers, methods, or remote work", async () => {
    const jazz = createJazz({ app, permissions, store: memory() });
    opened.push(jazz);
    await jazz.ready();
    let remoteCalls = 0;
    const options = {
      db: Jazz.fromDb(jazz.db),
      tables: app,
      apiKey: "sk_test_unused",
      stripeConfig: {
        httpClient: {
          getClientName: () => "forbidden-provider",
          makeRequest: () => {
            remoteCalls++;
            return Promise.reject(new Error("Provider work is forbidden."));
          },
        },
      },
    };
    const receipt = await Effect.runPromise(
      receiveWebhookEvent(options, {
        eventId: "evt_detached",
        type: "payment_method.detached",
        apiVersion: stripeApiVersion,
        accountId: "acct_test",
        livemode: false,
        kind: "paymentMethod",
        paymentMethodId: "pm_test",
        stripeCustomerId: null,
      }),
    );
    const claim = (await Effect.runPromise(claimWebhookEvent(options, receipt)))!;
    expect(await Effect.runPromise(consumePaymentMethodObservation(options, claim))).toEqual({
      changed: false,
    });
    expect(remoteCalls).toBe(0);
    expect(await Effect.runPromise(options.db.all(app.synza_customers))).toEqual([]);
    expect(await Effect.runPromise(options.db.all(app.synza_stripe_customer))).toEqual([]);
    expect(await Effect.runPromise(options.db.all(app.synza_stripe_payment_method))).toEqual([]);
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({ status: "processed", paymentMethodId: "pm_test", workKind: null });
  });

  it("accepts draft deletion without creating an invoice or making a provider request", async () => {
    const jazz = createJazz({ app, permissions, store: memory() });
    opened.push(jazz);
    await jazz.ready();
    let remoteCalls = 0;
    const options = {
      db: Jazz.fromDb(jazz.db),
      tables: app,
      apiKey: "sk_test_unused",
      stripeConfig: {
        httpClient: {
          getClientName: () => "forbidden-provider",
          makeRequest: () => {
            remoteCalls++;
            return Promise.reject(new Error("Provider work is forbidden."));
          },
        },
      },
    };
    await Effect.runPromise(
      billingTransaction(options.db, (tx) =>
        Effect.gen(function* () {
          const customer = yield* tx.insert(app.synza_customers, { customerId: "customer_test" });
          yield* tx.insert(app.synza_stripe_customer, {
            customerId: customer.id,
            stripeCustomerId: "cus_test",
            accountId: "acct_test",
            livemode: false,
          });
        }),
      ),
    );
    const receipt = await Effect.runPromise(
      receiveWebhookEvent(options, {
        eventId: "evt_deleted",
        type: "invoice.deleted",
        apiVersion: stripeApiVersion,
        accountId: "acct_test",
        livemode: false,
        kind: "invoice",
        invoiceId: "in_test",
        stripeCustomerId: "cus_test",
        subscriptionId: null,
        requestKey: null,
        operationId: null,
        planVersionId: null,
        metadataRequestId: null,
      }),
    );
    const claim = (await Effect.runPromise(claimWebhookEvent(options, receipt)))!;
    expect(await Effect.runPromise(consumeInvoiceObservation(options, claim))).toEqual({
      changed: false,
    });
    expect(remoteCalls).toBe(0);
    expect(await Effect.runPromise(options.db.all(app.synza_stripe_invoice))).toEqual([]);
    expect(await Effect.runPromise(options.db.all(app.synza_subscriptions))).toEqual([]);
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({ status: "processed", invoiceId: "in_test", workKind: null });
  });
});
