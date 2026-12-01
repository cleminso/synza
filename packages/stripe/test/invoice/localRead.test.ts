import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction } from "synza/effect";

import { makeBillingReads } from "#billing/billing.read.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

const instant = new Date("2026-01-01T00:00:00.000Z");

// @lat: [[billingReads#Financial reads]]
it.effect("reads visible Customer invoices in contract order with exact basic summaries", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const customer = yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_customers, {
        customerId: "invoice-customer",
        recordedAt: instant,
        updatedAt: instant,
      }),
    );
    assert.deepStrictEqual(
      yield* billingTransaction(db, (tx) => makeBillingReads(app).invoices(tx, customer.id)),
      [],
    );
    const other = yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_customers, {
        customerId: "other",
        recordedAt: instant,
        updatedAt: instant,
      }),
    );
    const insert = (invoiceId: string, customerId: string, createdAt: Date) =>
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
          recordedAt: instant,
          updatedAt: instant,
        }),
      );
    yield* insert("in_b", customer.id, instant);
    yield* insert("in_a", customer.id, instant);
    yield* insert("in_new", customer.id, new Date(instant.getTime() + 1));
    yield* insert("in_foreign", other.id, new Date(instant.getTime() + 2));
    const deleted = yield* insert("in_deleted", customer.id, instant);
    yield* billingTransaction(db, (tx) => tx.delete(app.synza_stripe_invoice, deleted.id));
    const before = yield* billingState(db);
    const result = yield* billingTransaction(db, (tx) =>
      makeBillingReads(app).invoices(tx, customer.id),
    );
    assert.deepStrictEqual(
      result.map((invoice) => invoice.invoiceId),
      ["in_new", "in_a", "in_b"],
    );
    assert.deepStrictEqual(result[0], {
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
    });
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);
