import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction, SynzaError } from "synza/effect";

import { makeBillingReads } from "#billing/billing.read.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import {
  app,
  type SynzaStripeInvoicePaymentSummaries,
} from "../fixtures/generatedHost/jazz.generated.ts";
import { seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";

const instant = new Date("2026-01-01T00:00:00.000Z");
const allocation = <Amount extends string | null>(
  invoicePaymentId: string,
  amountPaid: Amount,
) => ({
  invoicePaymentId,
  paymentType: "payment_record" as const,
  paymentId: "pyr_shared",
  status: "paid" as const,
  amountPaid,
});

// @lat: [[billingReads#Financial reads]]
it.effect("reads all visible Customer invoices in contract order with exact narrow summaries", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    assert.deepStrictEqual(
      yield* billingTransaction(db, (tx) => makeBillingReads(app).invoices(tx, seed.customerRowId)),
      [],
    );
    const other = yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_customers, {
        customerId: "other",
        recordedAt: instant,
        updatedAt: instant,
      }),
    );
    const insert = (
      invoiceId: string,
      customerId: string,
      createdAt: Date,
      payments: SynzaStripeInvoicePaymentSummaries | null,
    ) =>
      billingTransaction(db, (tx) =>
        tx.insert(app.synza_stripe_invoice, {
          customerId,
          invoiceId,
          createdAt,
          periodStartAt: instant,
          periodEndAt: instant,
          currency: "usd",
          total: -9007199254740993n,
          amountPaid: 1n,
          amountRemaining: 42n,
          paymentSummaries: payments,
          recordedAt: instant,
          updatedAt: instant,
        }),
      );
    yield* insert("in_b", seed.customerRowId, instant, null);
    yield* insert("in_a", seed.customerRowId, instant, []);
    yield* insert("in_new", seed.customerRowId, new Date(instant.getTime() + 1), [
      allocation("inpay_a", "9007199254740993"),
      allocation("inpay_b", null),
    ]);
    yield* insert("in_foreign", other.id, new Date(instant.getTime() + 2), []);
    const deleted = yield* insert("in_deleted", seed.customerRowId, instant, []);
    yield* billingTransaction(db, (tx) => tx.delete(app.synza_stripe_invoice, deleted.id));
    const before = yield* billingState(db);
    const reads = makeBillingReads(app);
    const result = yield* billingTransaction(db, (tx) => reads.invoices(tx, seed.customerRowId));
    assert.deepStrictEqual(
      result.map((invoice) => invoice.invoiceId),
      ["in_new", "in_a", "in_b"],
    );
    const expected = {
      invoiceId: "in_new",
      number: null,
      description: null,
      hostedUrl: null,
      createdAt: new Date(instant.getTime() + 1),
      periodStartAt: instant,
      periodEndAt: instant,
      status: null,
      currency: "usd",
      total: -9007199254740993n,
      amountPaid: 1n,
      amountRemaining: 42n,
      paymentSummaries: [
        { ...allocation("inpay_a", null), amountPaid: 9007199254740993n },
        allocation("inpay_b", null),
      ],
    };
    assert.deepStrictEqual(result[0], expected);
    assert.deepStrictEqual(result[1]!.paymentSummaries, []);
    assert.isNull(result[2]!.paymentSummaries);
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

// @lat: [[stripeSchema#Stripe tables#Invoice payment summaries]]
for (const payments of [
  [allocation("inpay_bad", "1.5")],
  [allocation("inpay_bad", "")],
  [allocation("inpay_bad", " 1")],
  [allocation("inpay_bad", "1e2")],
  [allocation("inpay_bad", "0x10")],
  [allocation("inpay_duplicate", "1"), allocation("inpay_duplicate", "2")],
  [{ ...allocation("inpay_bad", "1"), paymentType: "unknown" }],
]) {
  it.effect(`rejects corrupt invoice allocations ${JSON.stringify(payments)}`, () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      yield* billingTransaction(db, (tx) =>
        tx.insert(app.synza_stripe_invoice, {
          customerId: seed.customerRowId,
          invoiceId: "in_corrupt",
          createdAt: instant,
          periodStartAt: instant,
          periodEndAt: instant,
          currency: "usd",
          total: 1n,
          amountPaid: 1n,
          amountRemaining: 0n,
          paymentSummaries: payments,
          recordedAt: instant,
          updatedAt: instant,
        }),
      );
      const error = yield* Effect.flip(
        billingTransaction(db, (tx) => makeBillingReads(app).invoices(tx, seed.customerRowId)),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "INTERNAL_ERROR");
    }),
  );
}
