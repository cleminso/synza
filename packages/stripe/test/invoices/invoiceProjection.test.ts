import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { billingTransaction, SynzaError } from "synza/effect";
import {
  InvoiceObservationChanged,
  readInvoiceRevision,
  writeInvoiceProjection,
  type InvoiceProjection,
} from "../../src/invoice/invoiceProjection.storage.ts";
import { recordVerifiedInvoice } from "../../src/subscriptions/invoiceEvidence.storage.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/webhook.fixture.ts";

// @lat: [[stripeSchema#Stripe tables#Invoice payment summaries]]
it.effect(
  "records financial observations without accepting access and fences first insertion",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const invoice = makeInvoicePaidTransport(seed).invoice;
      const now = new Date(invoice.created * 1000);
      const projection: InvoiceProjection = {
        invoiceId: invoice.id,
        number: invoice.number,
        description: null,
        hostedUrl: null,
        createdAt: now,
        periodStartAt: new Date(invoice.period_start * 1000),
        periodEndAt: new Date(invoice.period_end * 1000),
        status: "paid",
        currency: invoice.currency,
        total: 2000n,
        amountPaid: 100n,
        amountRemaining: 1900n,
        paymentSummaries: [
          {
            invoicePaymentId: "inpay_partial",
            paymentType: "payment_record",
            paymentId: "pyr_external",
            status: "paid",
            amountPaid: "100",
          },
        ],
        syncedAt: now,
      };
      const before = yield* billingState(db);
      const original = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, invoice.id),
      );
      yield* billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          customerRowId: seed.customerRowId,
          expectedRevision: original,
          invoice: projection,
          now,
        }),
      );
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
      const stored = (yield* db.all(app.synza_stripe_invoice.where({ invoiceId: invoice.id })))[0]!;
      assert.strictEqual(stored.amountRemaining, 1900n);
      assert.deepStrictEqual(stored.paymentSummaries, projection.paymentSummaries);
      assert.isNull(stored.lineEvidence);
      assert.isString(stored.observationRevision);
      const stale = yield* Effect.flip(
        billingTransaction(db, (tx) =>
          writeInvoiceProjection(tx, app, {
            customerRowId: seed.customerRowId,
            expectedRevision: original,
            invoice: { ...projection, status: "draft" },
            now,
          }),
        ),
      );
      assert(stale instanceof InvoiceObservationChanged);
      assert.deepStrictEqual(
        yield* db.all(app.synza_stripe_invoice.where({ invoiceId: invoice.id })),
        [stored],
      );
    }),
);

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
it.effect(
  "fences verified writers and preserves their accepted line attribution during refresh",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const remote = makeInvoicePaidTransport(seed).invoice;
      const now = new Date(remote.created * 1000);
      const projection: InvoiceProjection = {
        invoiceId: remote.id,
        number: remote.number,
        description: null,
        hostedUrl: null,
        createdAt: now,
        periodStartAt: now,
        periodEndAt: new Date(remote.period_end * 1000),
        status: "paid",
        currency: "usd",
        total: 2000n,
        amountPaid: 2000n,
        amountRemaining: 0n,
        paymentSummaries: [],
        syncedAt: now,
      };
      const lines = [
        {
          lineId: "il_renewal",
          operationId: seed.sourceOperationId,
          assignmentId: seed.sourceAssignmentId,
          subscriptionId: seed.subscriptionId,
          subscriptionItemId: seed.subscriptionItemId,
          priceId: seed.stripePriceId,
          periodStartsAt: now.toISOString(),
          periodEndsAt: new Date(remote.period_end * 1000).toISOString(),
          proration: false,
        },
      ];
      const staleRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id),
      );
      yield* billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          customerRowId: seed.customerRowId,
          invoice: projection,
          expectedRevision: staleRevision,
          now,
        }),
      );
      const before = yield* billingState(db);
      const stale = yield* Effect.flip(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_subscriptions, seed.sourceAssignmentId, { phase: "ended" });
            yield* recordVerifiedInvoice(tx, app, {
              customerRowId: seed.customerRowId,
              operationId: seed.sourceOperationId,
              assignmentId: seed.sourceAssignmentId,
              now,
              expectedRevision: staleRevision,
              invoice: { ...projection, status: "paid", paymentSummaries: [], lineEvidence: lines },
            });
          }),
        ),
      );
      assert(stale instanceof InvoiceObservationChanged);
      assert.deepStrictEqual(yield* billingState(db), before);
      const freshRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id),
      );
      yield* billingTransaction(db, (tx) =>
        recordVerifiedInvoice(tx, app, {
          customerRowId: seed.customerRowId,
          operationId: seed.sourceOperationId,
          assignmentId: seed.sourceAssignmentId,
          now,
          expectedRevision: freshRevision,
          invoice: { ...projection, status: "paid", paymentSummaries: [], lineEvidence: lines },
        }),
      );
      const attributed = (yield* db.all(app.synza_stripe_invoice))[0]!;
      assert.deepStrictEqual(attributed.lineEvidence, lines);
      const refreshRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id),
      );
      yield* billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          customerRowId: seed.customerRowId,
          invoice: { ...projection, number: "REFRESHED" },
          expectedRevision: refreshRevision,
          now,
        }),
      );
      const refreshed = (yield* db.all(app.synza_stripe_invoice))[0]!;
      assert.deepStrictEqual(refreshed.lineEvidence, lines);
      assert.notStrictEqual(refreshed.observationRevision, attributed.observationRevision);
      const deleteRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id),
      );
      const deletion = yield* Effect.flip(
        billingTransaction(db, (tx) =>
          writeInvoiceProjection(tx, app, {
            customerRowId: seed.customerRowId,
            invoice: { ...projection, status: "draft" },
            expectedRevision: deleteRevision,
            now,
            deleteDraft: true,
          }),
        ),
      );
      assert(deletion instanceof SynzaError);
      assert.strictEqual(deletion.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_invoice), [refreshed]);
    }),
);
