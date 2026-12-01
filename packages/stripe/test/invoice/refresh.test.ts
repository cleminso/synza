import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { billingTransaction, SynzaError } from "synza/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { consumeInvoiceObservation } from "#invoice/consumeNotification.ts";
import { prepareInvoiceObservation } from "#invoice/observation.service.ts";
import { InvoiceObservationChanged } from "#invoice/projection.storage.ts";
import { claimWebhookEvent, recordWebhookFailure } from "#webhook/attempts.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  emptyWebhookWork,
  openWebhookStore,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";

const inputFor = (
  seed: Effect.Success<ReturnType<typeof seedInvoicePaid>>,
  eventId = "evt_invoice_observation",
): Extract<WebhookProcessingInput, { kind: "invoice" }> => ({
  kind: "invoice" as const,
  subscriptionId: null,
  operationId: null,
  planVersionId: null,
  metadataRequestId: null,
  requestKey: null,
  eventId,
  type: "invoice.updated" as const,
  apiVersion: stripeApiVersion,
  accountId: "acct_local",
  livemode: false,
  stripeCustomerId: seed.stripeCustomerId,
  invoiceId: seed.input.invoiceId,
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect("accepts invoice observations and completion without accepting access", () =>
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
    assert.isFalse(transport.requests.some(({ path }) => path.startsWith("/v1/invoice_payments")));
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
      stripeCustomerId: "cus_missing",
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

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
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
        const competing = yield* prepareInvoiceObservation(
          { ...options, stripeConfig: { httpClient: transport.httpClient } },
          inputFor(seed),
        );
        yield* billingTransaction(db, (tx) => competing.accept(tx, Effect.void));
        Object.assign(transport.invoice, { amount_paid: 900, amount_remaining: 1100 });
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(worker);
      const after = yield* billingState(db);
      assert.lengthOf(after.stripeInvoices, 1);
      assert.strictEqual(after.stripeInvoices[0]!.amountPaid, 900n);
      assert.strictEqual(after.stripeInvoices[0]!.amountRemaining, 1100n);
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

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Both workers stage real native transactions. The paused completion loses
// the commit race and must reevaluate against the other accepted transaction.
it.effect.each(["observation", "deletion"] as const)(
  "orders draft deletion against a competing native $0 acceptance",
  (pausedWriter) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      Object.assign(transport.invoice, {
        status: "draft",
        number: "DRAFT-BEFORE-DELETION",
        amount_paid: 0,
        amount_remaining: transport.invoice.total,
      });
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      };
      const observation = yield* receiveWebhookEvent(options, inputFor(seed, "evt_race_observe"));
      const deletion = yield* receiveWebhookEvent(options, {
        ...inputFor(seed, "evt_race_delete"),
        type: "invoice.deleted",
      });
      const observationClaim = (yield* claimWebhookEvent(options, observation))!;
      const deletionClaim = (yield* claimWebhookEvent(options, deletion))!;
      const before = yield* billingState(db);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const delayedClaim = pausedWriter === "observation" ? observationClaim : deletionClaim;
      const competingClaim = pausedWriter === "observation" ? deletionClaim : observationClaim;
      let pauseOnce = true;
      const competingDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              let completed = false;
              const result = yield* body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                  yield* tx.update(table, id, data, writeOptions);
                  if (id === delayedClaim.eventRowId) completed = true;
                }),
              });
              if (completed && pauseOnce) {
                pauseOnce = false;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return result;
            }),
          ),
      };
      const delayed = yield* consumeInvoiceObservation(
        { ...options, db: competingDb },
        delayedClaim,
      ).pipe(Effect.result, Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Deferred.await(entered);
        yield* consumeInvoiceObservation(options, competingClaim);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      assert.strictEqual((yield* Fiber.join(delayed))._tag, "Success");
      const after = yield* billingState(db);
      const marker = after.webhookEvents.find((row) => row.id === deletion.eventRowId)!;
      assert.strictEqual(marker.status, "processed");
      assert.strictEqual(marker.type, "invoice.deleted");
      assert.strictEqual(marker.invoiceId, seed.input.invoiceId);
      for (const receipt of after.webhookEvents) {
        assert.strictEqual(receipt.status, "processed");
        assertCompactedWebhookWork(receipt);
      }
      if (pausedWriter === "observation") {
        assert.isEmpty(after.stripeInvoices);
      } else {
        assert.lengthOf(after.stripeInvoices, 1);
        assert.instanceOf(after.stripeInvoices[0]!.$deletedAt, Date);
        assert.strictEqual(after.stripeInvoices[0]!.number, "DRAFT-BEFORE-DELETION");
        assert.strictEqual(after.stripeInvoices[0]!.total, BigInt(transport.invoice.total));
      }
      assert.deepStrictEqual(after.customers, before.customers);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      const reads = transport.requests.length;
      yield* consumeInvoiceObservation(options, observationClaim);
      yield* consumeInvoiceObservation(options, deletionClaim);
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.strictEqual(transport.requests.length, reads);
    }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect.each(["pending", "blocked", "ordinary", "otherAccount", "otherMode"] as const)(
  "does not treat $0 invoice evidence as a terminal deletion in this destination",
  (evidence) =>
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
      const input = {
        ...inputFor(seed, "evt_not_a_terminal_deletion"),
        type: evidence === "ordinary" ? ("invoice.updated" as const) : ("invoice.deleted" as const),
        accountId: evidence === "otherAccount" ? "acct_other" : "acct_local",
        livemode: evidence === "otherMode",
      };
      const receipt = yield* receiveWebhookEvent(options, input);
      if (evidence === "ordinary" || evidence === "blocked") {
        const claim = (yield* claimWebhookEvent(options, receipt))!;
        if (evidence === "ordinary") yield* consumeInvoiceObservation(options, claim);
        else yield* recordWebhookFailure(options, { ...claim, failure: "evidence_unavailable" });
      } else if (evidence === "otherAccount" || evidence === "otherMode") {
        // Completed foreign-destination fixture, not provider verification.
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
            ...emptyWebhookWork,
            invoiceId: input.invoiceId,
            status: "processed",
            attemptCount: 1,
            nextAttemptAt: null,
            processedAt: new Date(2_000),
          }),
        );
      }
      const retained = (yield* billingState(db)).webhookEvents;
      Object.assign(transport.invoice, {
        status: "paid",
        amount_paid: 700,
        amount_remaining: 1300,
      });
      const observation = yield* receiveWebhookEvent(options, inputFor(seed, "evt_valid_observe"));
      const claim = (yield* claimWebhookEvent(options, observation))!;
      yield* consumeInvoiceObservation(options, claim);
      const after = yield* billingState(db);
      assert.lengthOf(after.stripeInvoices, 1);
      assert.isNull(after.stripeInvoices[0]!.$deletedAt);
      assert.strictEqual(after.stripeInvoices[0]!.amountPaid, 700n);
      assert.strictEqual(after.stripeInvoices[0]!.amountRemaining, 1300n);
      assert.deepStrictEqual(
        after.webhookEvents.filter((row) => row.id === receipt.eventRowId),
        retained,
      );
      if (evidence === "pending" || evidence === "blocked") assert.deepInclude(retained[0]!, input);
      const completed = after.webhookEvents.find((row) => row.id === observation.eventRowId)!;
      assert.strictEqual(completed.status, "processed");
      assertCompactedWebhookWork(completed);
    }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect.each(["absent", "existing"] as const)(
  "rolls back $0 draft deletion and compaction together before original-claim reentry",
  (projection) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      Object.assign(transport.invoice, {
        status: "draft",
        number: "DRAFT-ORIGINAL",
        description: "Original accepted summary",
        amount_paid: 0,
        amount_remaining: transport.invoice.total,
      });
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      };
      if (projection === "existing") {
        const observed = yield* receiveWebhookEvent(options, inputFor(seed, "evt_before_rollback"));
        yield* consumeInvoiceObservation(options, (yield* claimWebhookEvent(options, observed))!);
      }
      const receipt = yield* receiveWebhookEvent(options, {
        ...inputFor(seed, "evt_delete_rollback"),
        type: "invoice.deleted",
      });
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      const before = yield* billingState(db);
      Object.assign(transport.invoice, {
        number: "DRAFT-NOT-ACCEPTED",
        description: "A later snapshot must not replace the summary",
        total: 9999,
      });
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
                  cause: "Injected failure after deletion completion and compaction.",
                });
              }),
            }),
          ),
      };
      const failed = yield* consumeInvoiceObservation({ ...options, db: failing }, claim).pipe(
        Effect.result,
      );
      assert.strictEqual(failed._tag, "Failure");
      assert.isTrue(injected);
      assert.deepStrictEqual(yield* billingState(db), before);
      const reads = transport.requests.length;
      yield* consumeInvoiceObservation(options, claim);
      const after = yield* billingState(db);
      const completed = after.webhookEvents.find((row) => row.id === receipt.eventRowId)!;
      assert.strictEqual(completed.status, "processed");
      assert.strictEqual(completed.invoiceId, seed.input.invoiceId);
      assertCompactedWebhookWork(completed);
      if (projection === "absent") {
        assert.isEmpty(after.stripeInvoices);
      } else {
        assert.lengthOf(after.stripeInvoices, 1);
        const original = before.stripeInvoices[0]!;
        const deleted = after.stripeInvoices[0]!;
        assert.instanceOf(deleted.$deletedAt, Date);
        assert.notStrictEqual(deleted.observationRevision, original.observationRevision);
        assert.deepStrictEqual(
          {
            ...deleted,
            $deletedAt: original.$deletedAt,
            updatedAt: original.updatedAt,
            observationRevision: original.observationRevision,
          },
          original,
        );
      }
      assert.strictEqual(transport.requests.length, reads);
      assert.deepStrictEqual(after.customers, before.customers);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      yield* consumeInvoiceObservation(options, claim);
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.strictEqual(transport.requests.length, reads);
    }),
);
