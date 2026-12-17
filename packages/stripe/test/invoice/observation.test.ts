import { assert, it } from "@effect/vitest";
import { Effect, Exit, Option, Result } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { apiVersion } from "@synza/stripe";

import { invoiceObservations } from "#invoice/observation.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { handleWebhook } from "#webhook/events.ts";

import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const invoices = app.synza_stripe_invoice;
const invoice = {
  object: "invoice",
  id: "in_one",
  customer: "cus_one",
  created: 1700000000,
  period_start: 1699000000,
  period_end: 1700000000,
  currency: "usd",
  total: -100,
  amount_paid: 20,
  amount_remaining: 5,
  number: "A",
  description: "Credit",
  hosted_invoice_url: "https://invoice.test/a",
  status: "open",
} as Stripe.Invoice;

// @lat: [[webhook#Supported events]]
it.effect("signed invoice observations update display without subscription or payment work", () =>
  Effect.gen(function* () {
    const { db, customerId, deliver } = yield* setup();
    for (const [type, status, amount] of [
      ["invoice.created", "draft", 10],
      ["invoice.updated", "draft", 20],
      ["invoice.finalized", "open", 30],
    ] as const) {
      yield* deliver(type, {
        status,
        total: amount,
        hosted_invoice_url: "https://user:password@example.com/",
      });
      const rows = yield* db.all(invoices);
      assert.lengthOf(rows, 1);
      assert.deepInclude(rows[0], {
        customerId,
        stripeInvoiceId: invoice.id,
        status,
        amount: BigInt(amount),
        hostedUrl: null,
      });
    }
    yield* deliver("invoice.created", { status: "draft", total: 10 });
    const [current] = yield* db.all(invoices);
    assert.deepInclude(current, { amount: 30n, status: "open" });
    assert.lengthOf(
      yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })),
      3,
    );
    assert.isEmpty(yield* db.all(app.synza_subscription));
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.isEmpty(yield* db.all(app.synza_activity_log));
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("two clients racing to record the same draft deletion leave one receipt", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { deliver } = yield* setup();
    const remove = (db: JazzDb) => deliver("invoice.deleted", { status: "draft" }, db);
    let competed = false;
    // Race the uncommitted claim against another client.
    const db: JazzDb = {
      ...left,
      serializableTransaction: (body) =>
        left.serializableTransaction((tx) =>
          body({
            ...tx,
            insert: (table, values) =>
              tx.insert(table, values).pipe(
                Effect.tap(() => {
                  if (competed) return Effect.void;
                  competed = true;
                  return remove(right).pipe(Effect.orDie);
                }),
              ),
          }),
        ),
    };
    yield* remove(db);
    assert.isTrue(competed);
    const rows = yield* left.serializableTransaction((tx) =>
      tx.all(app.synza_stripe_webhook_event),
    );
    assert.lengthOf(rows, 1);
    assert.strictEqual(rows[0].status, "processed");
  }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect("a lost deletion verdict cannot record a failure or undo deletion", () =>
  Effect.gen(function* () {
    const { db, deliver, observe } = yield* setup();
    yield* observe({ status: "draft" });
    let claimed = false;
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.tap(() => {
            if (claimed)
              return Effect.fail(
                new JazzError({ operation: "serializableTransaction", cause: "lost" }),
              );
            claimed = true;
            return Effect.void;
          }),
        ),
    };
    const error = yield* Effect.flip(deliver("invoice.deleted", { status: "draft" }, lost));
    assert.strictEqual(error._tag, "WebhookAcceptanceUnknown");
    assert.isEmpty(yield* db.all(invoices));
    assert.isEmpty(
      yield* db.all(app.synza_activity_log.where({ kind: "webhook.processing_failed" })),
    );
    const receipts = yield* db.all(app.synza_stripe_webhook_event);
    assert.lengthOf(receipts, 1);
    assert.strictEqual(receipts[0].status, "processed");
    yield* deliver("invoice.deleted", { status: "draft" });
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_webhook_event), receipts);
  }),
);

// @lat: [[webhookProcessing#Delivery verification]]
it.effect("unknown invoice ownership stays retryable until a Customer mapping exists", () =>
  Effect.gen(function* () {
    const { db, mapping, deliver } = yield* setup();
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_stripe_customer, mapping.id));
    const error = yield* Effect.flip(deliver("invoice.finalized"));
    assert.strictEqual(error._tag, "UnresolvedInvoiceOwner");
    assert.isEmpty(yield* db.all(invoices));
    assert.lengthOf(yield* db.all(app.synza_customer), 1);
    const [receipt] = yield* db.all(app.synza_stripe_webhook_event);
    assert.strictEqual(receipt.status, "failed");
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_customer, {
        customerId: mapping.customerId,
        stripeCustomerId: "cus_one",
      }),
    );
    yield* deliver("invoice.finalized");
    const rows = yield* db.all(invoices);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { customerId: mapping.customerId, stripeInvoiceId: invoice.id });
    const [retried] = yield* db.all(app.synza_stripe_webhook_event);
    assert.deepInclude(retried, { id: receipt.id, status: "processed", lastFailureCode: null });
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("skipped display does not fail delivery or restore a deleted draft", () =>
  Effect.gen(function* () {
    const { db, deliver } = yield* setup();
    yield* deliver("invoice.created", { status: "draft", total: 0.5 });
    assert.isEmpty(yield* db.all(invoices));
    yield* deliver("invoice.deleted", { status: "draft" });
    yield* deliver("invoice.updated", { status: "draft" });
    assert.isEmpty(yield* db.all(invoices));
    assert.lengthOf(
      yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })),
      3,
    );
  }),
);

// @lat: [[invoice#Invoice summaries]]
it.effect("records independent amounts and replaces the complete snapshot", () =>
  Effect.gen(function* () {
    const { db, observe } = yield* setup();
    assert.strictEqual(yield* observe(), "recorded");
    const [row] = yield* db.all(invoices);
    assert.deepInclude(row, {
      amount: -100n,
      amountPaid: 20n,
      amountRemaining: 5n,
      createdAt: new Date(1700000000000),
      periodStartAt: new Date(1699000000000),
      periodEndAt: new Date(1700000000000),
      hostedUrl: invoice.hosted_invoice_url,
    });
    for (const invalid of [
      { total: Number.MAX_SAFE_INTEGER + 1 },
      { amount_paid: -1 },
      { amount_remaining: -1 },
      { amount_paid: 1.5 },
      { amount_remaining: NaN },
      { created: 8640000000001 },
      { period_start: 1.5 },
      { period_end: Infinity },
    ]) {
      assert.strictEqual(yield* observe(invalid), "skipped");
    }
    assert.deepStrictEqual(yield* db.all(invoices), [row]);
    const cleared = { number: null, description: null, status: null };
    assert.strictEqual(
      yield* observe({ ...cleared, hosted_invoice_url: null, total: 0 }),
      "recorded",
    );
    assert.deepStrictEqual(yield* db.all(invoices), [
      { ...row, ...cleared, hostedUrl: null, amount: 0n },
    ]);
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect(
  "refuses a different invoice owner, mapping, destination, or missing native Customer",
  () =>
    Effect.gen(function* () {
      const { db, observe, customerId, mapping } = yield* setup();
      assert.strictEqual(yield* observe({ customer: "cus_other" }), "skipped");
      assert.isEmpty(yield* db.all(invoices));
      yield* observe();
      const original = yield* db.all(invoices);
      const other = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_customer, { customerId: "other" }),
      );
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_customer, mapping.id, { customerId: other.id }),
      );
      assert.strictEqual(yield* observe({ id: "in_other" }), "skipped");
      const owner = Option.some({ customerId: other.id, stripeCustomerId: "cus_one" });
      const { displayInvoice } = invoiceObservations(db, app);
      assert.strictEqual(yield* displayInvoice(invoice.id, invoice, owner), "skipped");
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_customer, other.id));
      assert.strictEqual(
        yield* displayInvoice("in_other", { ...invoice, id: "in_other" }, owner),
        "skipped",
      );
      assert.deepStrictEqual(yield* db.all(invoices), original);
      assert.strictEqual(original[0].customerId, customerId);
    }),
);

// @lat: [[webhookProcessing#Delivery verification]]
it.effect.each(["native", "Stripe"])("rejects an ambiguous %s Customer mapping", (side) =>
  Effect.gen(function* () {
    const { db, customerId, deliver, observe } = yield* setup();
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const other = yield* tx.insert(app.synza_customer, { customerId: "other" });
        yield* tx.insert(app.synza_stripe_customer, {
          customerId: side === "native" ? customerId : other.id,
          stripeCustomerId: side === "Stripe" ? "cus_one" : "cus_other",
        });
      }),
    );
    const failure = yield* Effect.flip(deliver("invoice.finalized"));
    assert.strictEqual(failure._tag, "CustomerMappingConflict");
    assert.strictEqual(yield* observe(), "skipped");
    assert.isEmpty(yield* db.all(invoices));
  }),
);

// @lat: [[webhookProcessing#Retention and removal]]
it.effect(
  "a failed deletion permits updates until redelivery removes the invoice without a mapping",
  () =>
    Effect.gen(function* () {
      const { db, observe, mapping, deliver } = yield* setup();
      yield* deliver("invoice.created", { status: "draft" });
      const broken: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              delete: () => Effect.fail(new JazzError({ operation: "delete", cause: "failed" })),
            }),
          ),
      };
      const failure = yield* Effect.flip(deliver("invoice.deleted", { status: "draft" }, broken));
      assert.strictEqual(failure._tag, "JazzError");
      assert.lengthOf(yield* db.all(invoices), 1);
      assert.strictEqual(yield* observe({ total: 42 }), "recorded");
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_stripe_customer, mapping.id));
      yield* deliver("invoice.deleted", { status: "draft" });
      assert.deepStrictEqual(yield* db.all(invoices), []);
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          customerId: mapping.customerId,
          stripeCustomerId: "cus_one",
        }),
      );
      assert.strictEqual(yield* observe(), "skipped");
      assert.deepStrictEqual(yield* db.all(invoices), []);
    }),
);

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("preserves unexpected invoice display defects", () =>
  Effect.gen(function* () {
    const { db, observe } = yield* setup();
    const defect = new Error("unexpected storage defect");
    const broken: JazzDb = { ...db, serializableTransaction: () => Effect.die(defect) };
    const exit = yield* Effect.exit(observe({}, broken));
    assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect);
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("reports skipped when Jazz loses the display verdict after commit", () =>
  Effect.gen(function* () {
    const { db, customerId, observe } = yield* setup();
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(
            Effect.andThen(
              Effect.fail(new JazzError({ operation: "serializableTransaction", cause: "lost" })),
            ),
          ),
    };
    assert.strictEqual(yield* observe({}, lost), "skipped");
    const rows = yield* db.all(invoices);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { customerId, stripeInvoiceId: invoice.id });
  }),
);

const setup = Effect.fnUntraced(function* () {
  const db = yield* memoryDatabase({ app, permissions });
  const { id: customerId } = yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_customer, { customerId: "org" }),
  );
  const mapping = yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_stripe_customer, { customerId, stripeCustomerId: "cus_one" }),
  );
  const owner = Option.some({ customerId, stripeCustomerId: "cus_one" });
  const observe = (changes: Partial<Stripe.Invoice> = {}, storage = db) =>
    invoiceObservations(storage, app).displayInvoice(
      changes.id ?? invoice.id,
      { ...invoice, ...changes },
      owner,
    );
  const client = stripeClient(() => {
    throw new Error("Invoice display must not call Stripe");
  });
  const deliver = (type: string, changes: Partial<Stripe.Invoice> = {}, storage = db) => {
    const secret = "whsec_invoice";
    const body = JSON.stringify({
      object: "event",
      id: `evt_${type.replace(".", "_")}`,
      type,
      livemode: false,
      api_version: apiVersion,
      data: { object: { ...invoice, ...changes } },
    });
    const signature = client.webhooks.generateTestHeaderString({ payload: body, secret });
    return handleWebhook(
      {
        db: storage,
        tables: app,
        stripe: client,
        webhook: { secret, livemode: false, account: "acct_one" },
      },
      body,
      signature,
    );
  };
  return { db, customerId, mapping, observe, deliver };
});
