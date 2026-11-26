import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import { billingTransaction, SynzaError } from "synza/effect";
import { consumeInvoiceObservation } from "../../src/invoice/consumeNotification.ts";
import { prepareInvoiceObservation } from "../../src/invoice/observation.service.ts";
import { InvoiceObservationChanged } from "../../src/invoice/projection.storage.ts";
import { stripeApiVersion } from "../../src/internal/stripeRequest.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveEvent.ts";
import { claimWebhookEvent } from "../../src/webhook/attempts.ts";
import type { WebhookProcessingInput } from "../../src/webhook/processing.schema.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

const inputFor = (
  seed: Effect.Success<ReturnType<typeof seedInvoicePaid>>,
  eventId = "evt_invoice_observation",
): Extract<WebhookProcessingInput, { kind: "invoice" }> => ({
  version: 1 as const,
  kind: "invoice" as const,
  webhookIdentities: {
    eventId,
    type: "invoice.updated" as const,
    apiVersion: stripeApiVersion,
    accountId: "acct_local",
    livemode: false,
    stripeCustomerId: seed.stripeCustomerId,
  },
  invoiceId: seed.input.invoiceId,
  deletedInvoice: null,
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect("accepts invoice observations and completion without accepting access", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    const transport = makeInvoicePaidTransport(seed);
    Object.assign(transport.payment.payment, {
      type: "payment_record",
      payment_record: "pyr_external",
    });
    const options = {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: transport.httpClient },
    };
    const before = yield* billingState(db);
    const receipt = yield* receiveWebhookEvent(options, inputFor(seed));
    const claim = yield* claimWebhookEvent(options, { eventRowId: receipt.eventRowId });
    assert(claim);
    yield* consumeInvoiceObservation(options, claim);
    const after = yield* billingState(db);
    assert.deepStrictEqual(after.subscriptions, before.subscriptions);
    assert.deepStrictEqual(after.entitlements, before.entitlements);
    assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
    assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
    assert.strictEqual(after.webhookEvents[0]!.status, "processed");
    const invoice = (yield* db.all(
      app.synza_stripe_invoice.where({ invoiceId: seed.input.invoiceId }),
    ))[0]!;
    assert.strictEqual(invoice.status, "paid");
    assert.strictEqual(invoice.paymentSummaries![0]!.paymentType, "payment_record");
    assert.isNull(invoice.lineEvidence);
    assert.isFalse((yield* consumeInvoiceObservation(options, claim)).changed);
  }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect("retains an unknown Customer receipt without creating or processing it", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    const transport = makeInvoicePaidTransport(seed);
    const options = {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: transport.httpClient },
    };
    const input = inputFor(seed);
    const before = yield* billingState(db);
    const receipt = yield* receiveWebhookEvent(options, {
      ...input,
      webhookIdentities: { ...input.webhookIdentities, stripeCustomerId: "cus_missing" },
    });
    const claim = yield* claimWebhookEvent(options, { eventRowId: receipt.eventRowId });
    assert(claim);
    const error = yield* Effect.flip(consumeInvoiceObservation(options, claim));
    assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    const after = yield* billingState(db);
    assert.deepStrictEqual(after.customers, before.customers);
    assert.deepStrictEqual(after.subscriptions, before.subscriptions);
    assert.strictEqual(after.webhookEvents[0]!.status, "processing");
    assert.isEmpty(yield* db.all(app.synza_stripe_invoice));
  }),
);

// @lat: [[stripeSchema#Stripe tables#Invoice payment summaries]]
it.effect("rejects reversed prepared fetch completion instead of regressing the projection", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    const transport = makeInvoicePaidTransport(seed);
    const options = {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: transport.httpClient },
    };
    Object.assign(transport.invoice, { status: "open", amount_paid: 0, amount_remaining: 2000 });
    const first = yield* prepareInvoiceObservation(options, inputFor(seed));
    Object.assign(transport.invoice, { status: "paid", amount_paid: 2000, amount_remaining: 0 });
    const second = yield* prepareInvoiceObservation(options, inputFor(seed, "evt_newer"));
    yield* billingTransaction(db, (tx) => second.accept(tx, Effect.void));
    const accepted = yield* db.all(app.synza_stripe_invoice);
    const error = yield* Effect.flip(billingTransaction(db, (tx) => first.accept(tx, Effect.void)));
    assert(error instanceof InvoiceObservationChanged);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_invoice), accepted);
    assert.strictEqual(accepted[0]!.status, "paid");
  }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect(
  "refetches a stale observation and completes the original receipt without changing access",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      Object.assign(transport.invoice, {
        status: "open",
        amount_paid: 100,
        amount_remaining: 1900,
      });
      transport.payment.amount_paid = 100;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      let paused = false;
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: {
          httpClient: {
            ...transport.httpClient,
            makeRequest: async (...args: Parameters<typeof transport.httpClient.makeRequest>) => {
              const response = await transport.httpClient.makeRequest(...args);
              if (
                !paused &&
                new URL(args[2], "https://stripe.invalid").pathname ===
                  `/v1/invoices/${seed.input.invoiceId}`
              ) {
                paused = true;
                await runPromise(
                  Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
                );
              }
              return response;
            },
          },
        },
      };
      const receipt = yield* receiveWebhookEvent(options, inputFor(seed));
      const claim = yield* claimWebhookEvent(options, receipt);
      assert(claim);
      const before = yield* billingState(db);
      const worker = yield* Effect.forkChild(consumeInvoiceObservation(options, claim));
      yield* Effect.gen(function* () {
        yield* Deferred.await(entered);
        Object.assign(transport.invoice, { amount_paid: 700, amount_remaining: 1300 });
        transport.payment.amount_paid = 700;
        const competing = yield* prepareInvoiceObservation(
          { ...options, stripeConfig: { httpClient: transport.httpClient } },
          inputFor(seed),
        );
        yield* billingTransaction(db, (tx) => competing.accept(tx, Effect.void));
        Object.assign(transport.invoice, { amount_paid: 900, amount_remaining: 1100 });
        transport.payment.amount_paid = 900;
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(worker);
      const after = yield* billingState(db);
      assert.lengthOf(after.stripeInvoices, 1);
      assert.strictEqual(after.stripeInvoices[0]!.amountPaid, 900n);
      assert.strictEqual(after.stripeInvoices[0]!.amountRemaining, 1100n);
      assert.strictEqual(after.stripeInvoices[0]!.paymentSummaries![0]!.amountPaid, "900");
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
      assert.strictEqual(after.webhookEvents[0]!.id, receipt.eventRowId);
      assert.strictEqual(after.webhookEvents[0]!.eventId, before.webhookEvents[0]!.eventId);
      assert.strictEqual(
        after.webhookEvents[0]!.attemptCount,
        before.webhookEvents[0]!.attemptCount,
      );
      assert.isNull(after.webhookEvents[0]!.claimId);
      assert.strictEqual(after.webhookEvents[0]!.status, "processed");
      assert(transport.requests.every((request) => request.method === "GET"));
      const reads = transport.requests.length;
      yield* consumeInvoiceObservation(options, claim);
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.strictEqual(transport.requests.length, reads);
    }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect(
  "rolls back invoice refresh with failed completion and reenters the original receipt",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      };
      const receipt = yield* receiveWebhookEvent(options, inputFor(seed));
      const claim = yield* claimWebhookEvent(options, receipt);
      assert(claim);
      const before = yield* billingState(db);
      let injected = false;
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                yield* tx.update(table, id, data, writeOptions);
                if (id !== receipt.eventRowId) return;
                injected = true;
                return yield* new JazzError({
                  operation: "update",
                  cause: "Lost invoice completion.",
                });
              }),
            }),
          ),
      };
      yield* Effect.flip(consumeInvoiceObservation({ ...options, db: failing }, claim));
      assert.isTrue(injected);
      assert.deepStrictEqual(yield* billingState(db), before);
      yield* consumeInvoiceObservation(options, claim);
      const completed = yield* billingState(db);
      assert.lengthOf(completed.stripeInvoices, 1);
      const recovered = completed.stripeInvoices[0]!;
      assert.strictEqual(recovered.invoiceId, transport.invoice.id);
      assert.strictEqual(recovered.customerId, seed.customerRowId);
      assert.strictEqual(recovered.total, BigInt(transport.invoice.total));
      assert.strictEqual(recovered.amountPaid, BigInt(transport.invoice.amount_paid));
      assert.strictEqual(recovered.amountRemaining, BigInt(transport.invoice.amount_remaining));
      assert.deepStrictEqual(recovered.paymentSummaries, [
        {
          invoicePaymentId: transport.payment.id,
          paymentType: "charge",
          paymentId: transport.payment.payment.charge,
          status: "paid",
          amountPaid: String(transport.payment.amount_paid),
        },
      ]);
      assert.strictEqual(completed.webhookEvents[0]!.status, "processed");
      assert.strictEqual(completed.webhookEvents[0]!.id, receipt.eventRowId);
      assert.strictEqual(completed.webhookEvents[0]!.eventId, before.webhookEvents[0]!.eventId);
      assert.strictEqual(
        completed.webhookEvents[0]!.attemptCount,
        before.webhookEvents[0]!.attemptCount,
      );
      const reads = transport.requests.length;
      yield* consumeInvoiceObservation(options, claim);
      assert.deepStrictEqual(yield* billingState(db), completed);
      assert.strictEqual(transport.requests.length, reads);
    }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect("rejects a Customer association changed during observation preparation", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    const transport = makeInvoicePaidTransport(seed);
    const options = {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: transport.httpClient },
    };
    const prepared = yield* prepareInvoiceObservation(options, inputFor(seed));
    const association = (yield* db.all(
      app.synza_stripe_customer.where({
        customerId: seed.customerRowId,
      }),
    ))[0]!;
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_stripe_customer, association.id, {
        stripeCustomerId: "cus_rebound",
      }),
    );
    const before = yield* billingState(db);
    const error = yield* Effect.flip(
      billingTransaction(db, (tx) => prepared.accept(tx, Effect.void)),
    );
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);
