import { assert, it } from "@effect/vitest";
import { Effect, Latch, Logger } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { apiVersion } from "@synza/stripe";
import { createSynza } from "synza";
import { createSynza as createScopedSynza } from "synza/effect";

import { catalogProvider } from "#catalog/publication.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";
import { webhookRequest } from "#webhook/events.ts";

import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const invoices = app.synza_stripe_invoice;
const receipts = app.synza_stripe_webhook_event;

// @lat: [[webhook#Failure results]]
it.effect(
  "reports blocked collection despite unresolved lifecycle work, but not on completed replay",
  () =>
    Effect.gen(function* () {
      const { db, deliver, accepted } = yield* setup();
      const messages: unknown[] = [];
      const logger = Logger.layer([
        Logger.make(({ message }) => {
          messages.push(message);
        }),
      ]);
      const failed = (id: number, parent: null | undefined) =>
        deliver("invoice.finalization_failed", id, {
          parent,
          status: "draft",
          last_finalization_error: { code: "customer_tax_location_invalid", message: "private" },
        }).pipe(Effect.provide(logger));
      yield* Effect.flip(failed(1, undefined));
      yield* failed(2, null);
      yield* failed(2, null);
      assert.deepStrictEqual(
        messages,
        [1, 2].map((id) => [
          "Invoice finalization failed",
          {
            eventId: `evt_invoice_finalization_failed_${id}`,
            invoiceId: "in_one",
            reason: "customer_location",
          },
        ]),
      );
      assert.lengthOf(yield* db.all(receipts.where({ status: "failed" })), 1);
      assert.isEmpty(yield* db.all(invoices));
      assert.isEmpty(accepted);
    }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("only finalized snapshots advance display, including unchanged newer values", () =>
  Effect.gen(function* () {
    const { db, deliver } = yield* setup();
    yield* deliver("invoice.updated", 1, { status: "draft" });
    yield* deliver("invoice.updated", 2, { status: null });
    assert.isEmpty(yield* db.all(invoices));
    yield* deliver("invoice.finalized", 3);
    yield* deliver("invoice.updated", 6);
    yield* deliver("invoice.updated", 5, { total: 15 });
    yield* deliver("invoice.updated", 7, { status: "draft" });
    const [row] = yield* db.all(invoices);
    assert.deepInclude(row, {
      totalAmountMinorUnits: -100n,
      status: "open",
      observedAt: new Date(6000),
    });
    yield* deliver("invoice.paid", 6, { status: "paid", total: 40 });
    yield* deliver("invoice.finalized", 3);
    const rows = yield* db.all(invoices);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { totalAmountMinorUnits: 40n, status: "paid" });
    assert.lengthOf(yield* db.all(receipts.where({ status: "processed" })), 7);
    assert.isEmpty(yield* db.all(app.synza_subscription));
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.isEmpty(yield* db.all(app.synza_activity_log));
  }),
);

// @lat: [[stripe#Verification by operation#Invoice evidence]]
it.effect("preserves historical receipts and orders legacy rows by the first known event", () =>
  Effect.gen(function* () {
    const { db, synzaCustomerId, deliver } = yield* setup();
    const legacy = yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.insert(invoices, {
          synzaCustomerId,
          stripeInvoiceId: "in_one",
          status: "open",
          currency: "usd",
          totalAmountMinorUnits: 1n,
          paidAmountMinorUnits: 0n,
          remainingAmountMinorUnits: 1n,
          createdAt: new Date(9000),
          periodStartAt: new Date(0),
          periodEndAt: new Date(9000),
        });
        return yield* tx.insert(receipts, {
          stripeEventId: "evt_invoice_deleted_2",
          eventType: "invoice.deleted",
          stripeResourceId: "in_old",
          status: "processed",
          payload: {},
          attemptCount: 1,
        });
      }),
    );
    yield* deliver("invoice.created", 1, { status: "draft" });
    yield* deliver("invoice.deleted", 2, { id: "in_old" });
    yield* deliver("invoice.deleted", 3);
    assert.deepStrictEqual(yield* db.all(receipts), [legacy]);
    assert.lengthOf(yield* db.all(invoices), 1);
    yield* deliver("invoice.updated", 5);
    yield* deliver("invoice.updated", 4, { total: 2 });
    const [row] = yield* db.all(invoices);
    assert.deepInclude(row, { totalAmountMinorUnits: -100n, observedAt: new Date(5000) });
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("a competing newer observation wins across two Jazz clients", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { deliver, accepted } = yield* setup(right);
    const newer = deliver("invoice.updated", 3, { total: 30 });
    // @lat: [[webhook#invoice.updated]]
    yield* deliver("invoice.finalized", 2, { total: 20 }, beforeFirstCommit(left, newer));
    assert.deepStrictEqual(accepted, [{ name: "invoice.updated", payload: expectedUpdate(30n) }]);
    const rows = yield* right.all(invoices);
    assert.lengthOf(rows, 1);
    assert.strictEqual(rows[0].totalAmountMinorUnits, 30n);
    assert.lengthOf(yield* right.all(receipts.where({ status: "processed" })), 2);
  }),
);

// @lat: [[invoice#Invoice summaries]]
it.effect("keeps independent amounts and replaces nullable facts only on coherent snapshots", () =>
  Effect.gen(function* () {
    const { db, synzaCustomerId, deliver } = yield* setup();
    yield* deliver("invoice.finalized", 1);
    const [row] = yield* db.all(invoices);
    assert.deepInclude(row, {
      synzaCustomerId,
      totalAmountMinorUnits: -100n,
      paidAmountMinorUnits: 20n,
      remainingAmountMinorUnits: 5n,
      createdAt: new Date(1700000000000),
      periodStartAt: new Date(1699000000000),
      periodEndAt: new Date(1700000000000),
      hostedUrl: "https://invoice.test/a",
    });
    let time = 2;
    for (const invalid of [
      { total: Number.MAX_SAFE_INTEGER + 1 },
      { amount_paid: -1 },
      { amount_remaining: -1 },
      { amount_paid: 1.5 },
      { amount_remaining: null },
      { created: 8640000000001 },
      { period_start: 1.5 },
      { period_end: null },
      { status: null, status_transitions: { finalized_at: 8640000000001 } },
    ]) {
      yield* deliver("invoice.updated", time++, invalid);
      assert.deepStrictEqual(yield* db.all(invoices), [row]);
    }
    const [bad] = yield* db.all(receipts.where({ stripeEventId: "evt_invoice_updated_3" }));
    assert.strictEqual(bad.status, "processed");
    assert.deepStrictEqual(bad.payload, { status: "open", amount_remaining: 5, currency: "usd" });
    yield* deliver("invoice.updated", time, {
      number: null,
      description: null,
      status: null,
      status_transitions: { finalized_at: 1 },
      hosted_invoice_url: "https://user:password@example.com/",
      total: 0,
    });
    assert.deepStrictEqual(yield* db.all(invoices), [
      {
        ...row,
        number: null,
        description: null,
        status: null,
        totalAmountMinorUnits: 0n,
        hostedUrl: null,
        observedAt: new Date(time * 1000),
      },
    ]);
  }),
);

// @lat: [[webhook#Duplicates, ordering, and retries]]
it.effect("an unknown owner is skipped and replay cannot follow a later association", () =>
  Effect.gen(function* () {
    const { db, mapping, deliver } = yield* setup();
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_stripe_customer, mapping.id));
    yield* deliver("invoice.finalized", 1);
    assert.isEmpty(yield* db.all(invoices));
    assert.lengthOf(yield* db.all(app.synza_customer), 1);
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_customer, {
        synzaCustomerId: mapping.synzaCustomerId,
        stripeCustomerId: "cus_one",
      }),
    );
    yield* deliver("invoice.finalized", 1);
    assert.isEmpty(yield* db.all(invoices));
    yield* deliver("invoice.updated", 2);
    assert.lengthOf(yield* db.all(invoices), 1);
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("conflicting owners cannot transfer an Invoice", () =>
  Effect.gen(function* () {
    const { db, deliver } = yield* setup();
    yield* deliver("invoice.finalized", 1);
    const original = yield* db.all(invoices);
    const other = yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_customer, { customerId: "other" }),
    );
    for (const stripeCustomerId of ["cus_other", "cus_one"]) {
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, { synzaCustomerId: other.id, stripeCustomerId }),
      );
      yield* Effect.flip(deliver("invoice.updated", 2, { customer: stripeCustomerId }));
      assert.deepStrictEqual(yield* db.all(invoices), original);
    }
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("lost acceptance preserves the observation and its completed receipt", () =>
  Effect.gen(function* () {
    const { db, synzaCustomerId, deliver } = yield* setup();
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
    const error = yield* Effect.flip(deliver("invoice.finalized", 1, {}, lost));
    assert.strictEqual(error._tag, "WebhookAcceptanceUnknown");
    const original = yield* db.all(receipts);
    assert.lengthOf(original, 1);
    assert.strictEqual(original[0].status, "processed");
    const accepted = yield* db.all(invoices);
    assert.lengthOf(accepted, 1);
    assert.deepInclude(accepted[0], {
      synzaCustomerId,
      stripeInvoiceId: "in_one",
      observedAt: new Date(1000),
      status: "open",
      currency: "usd",
      totalAmountMinorUnits: -100n,
      paidAmountMinorUnits: 20n,
      remainingAmountMinorUnits: 5n,
      number: "A",
      description: "Credit",
      hostedUrl: "https://invoice.test/a",
      createdAt: new Date(1700000000000),
      periodStartAt: new Date(1699000000000),
      periodEndAt: new Date(1700000000000),
    });
    yield* deliver("invoice.finalized", 1);
    assert.deepStrictEqual(yield* db.all(receipts), original);
    assert.deepStrictEqual(yield* db.all(invoices), accepted);
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("missing or contradictory relationships cannot establish a standalone payment", () =>
  Effect.gen(function* () {
    const { db, deliver } = yield* setup();
    yield* Effect.flip(deliver("invoice.paid", 1, { parent: undefined }));
    yield* Effect.flip(deliver("invoice.paid", 2, { billing_reason: "subscription_create" }));
    yield* Effect.flip(deliver("invoice.paid", 3, { subscription: "sub_one" }));
    assert.isEmpty(yield* db.all(receipts.where({ status: "processed" })));
    assert.isEmpty(yield* db.all(invoices));
    yield* deliver("invoice.finalized", 4, { parent: undefined });
    assert.lengthOf(yield* db.all(invoices), 1);
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect("does not acknowledge a linked invoice payment as display-only", () =>
  Effect.gen(function* () {
    const { db, mapping, deliver } = yield* setup();
    yield* Effect.flip(
      deliver("invoice.paid", 1, {
        parent: { type: "subscription_details", subscription_details: { subscription: "sub_one" } },
      }),
    );
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_subscription, {
        stripeCustomerMappingId: mapping.id,
        paymentRoute: "direct",
        stripeStartInvoiceId: "in_one",
      }),
    );
    yield* Effect.flip(deliver("invoice.paid", 2));
    assert.isEmpty(yield* db.all(receipts.where({ status: "processed" })));
  }),
);

// @lat: [[webhook#Handler execution]]
it("keeps both accepted notifications when subsequent provider work fails", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const provider = stripeProvider({
    client,
    account: "acct_one",
    livemode: false,
    webhookSecret: secret,
  });
  const totals: bigint[] = [];
  const billing = createSynza({
    plans: [],
    storage: { type: "host", load: () => ({ jazz, app }) },
    provider: {
      ...provider,
      connect(...args: Parameters<typeof provider.connect>) {
        const operations = provider.connect(...args);
        return {
          ...operations,
          webhook: Effect.fnUntraced(function* (first, notify) {
            yield* operations.webhook(first, notify);
            yield* operations.webhook(request("invoice.updated", 2, { total: 25 }), notify);
            return yield* Effect.fail({ _tag: "StripeReadFailed" });
          }),
        };
      },
    },
    on: {
      "*": ({ event }) => {
        if (event.name === "invoice.updated") totals.push(event.payload.invoice.total);
      },
    },
  });
  try {
    await billing.ready();
    const observer = await jazz.createClient();
    const db = Jazz.fromDb(observer.db);
    await Effect.runPromise(Effect.scoped(setup(db)));
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await billing.handler(request("invoice.finalized", 1));
      assert.strictEqual(response.status, 503);
      assert.deepStrictEqual(totals, [-100n, 25n]);
      const { customerId, invoice } = expectedUpdate(25n);
      assert.deepStrictEqual((await billing.listInvoices({ customerId })).data, [invoice]);
      const processed = await Effect.runPromise(db.all(receipts.where({ status: "processed" })));
      assert.sameMembers(
        processed.map((row) => row.stripeEventId),
        ["evt_invoice_finalized_1", "evt_invoice_updated_2"],
      );
    }
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhook#Handler execution]]
it("accepts before notification, waits for both handlers and isolates failures", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const entered = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const wildcard = Latch.makeUnsafe();
  const finish = Latch.makeUnsafe();
  const calls: unknown[] = [];
  const billing = createSynza({
    plans: [],
    storage: { type: "host", load: () => ({ jazz, app }) },
    provider: stripeProvider({
      client,
      account: "acct_one",
      livemode: false,
      webhookSecret: secret,
    }),
    on: {
      "invoice.updated": async ({ payload }) => {
        calls.push(structuredClone(payload));
        if (payload.invoice.total === -100n) {
          entered.openUnsafe();
          await Effect.runPromise(release.await);
          payload.invoice.createdAt.setTime(0);
          throw new Error("private named failure");
        }
      },
      "*": ({ event }) => {
        calls.push(event);
        if (event.name === "invoice.updated" && event.payload.invoice.total === -100n) {
          wildcard.openUnsafe();
          return Effect.runPromise(finish.await).then(() => {
            throw new Error("private wildcard failure");
          });
        }
        throw new Error("synchronous failure");
      },
    },
  });
  try {
    await billing.ready();
    const observer = await jazz.createClient();
    const db = Jazz.fromDb(observer.db);
    await Effect.runPromise(Effect.scoped(setup(db)));
    const send = () => billing.handler(request("invoice.finalized", 1));
    let acknowledged = false;
    const first = send().then((response) => {
      acknowledged = true;
      return response;
    });
    await Promise.race([Effect.runPromise(entered.await), first]);
    assert.isFalse(acknowledged);
    const original = await billing.listInvoices({ customerId: "org" });
    assert.strictEqual(original.total, 1);
    const payload = expectedUpdate(-100n);
    assert.deepStrictEqual(original.data, [payload.invoice]);
    assert.deepStrictEqual(calls, [payload]);
    assert.strictEqual((await send()).status, 204);
    assert.deepStrictEqual(calls, [payload]);
    const next = await billing.handler(request("invoice.updated", 2, { total: 25 }));
    assert.strictEqual(next.status, 204);
    const changed = expectedUpdate(25n);
    release.openUnsafe();
    await Promise.race([Effect.runPromise(wildcard.await), first]);
    assert.strictEqual((await send()).status, 204);
    assert.isFalse(acknowledged);
    assert.deepStrictEqual(calls, [
      payload,
      changed,
      { name: "invoice.updated", payload: changed },
      { name: "invoice.updated", payload },
    ]);
    finish.openUnsafe();
    assert.strictEqual((await first).status, 204);
    assert.deepStrictEqual((await billing.listInvoices({ customerId: "org" })).data, [
      changed.invoice,
    ]);
    assert.lengthOf(await observer.db.all(receipts.where({ status: "processed" })), 2);
  } finally {
    release.openUnsafe();
    finish.openUnsafe();
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhook#invoice.updated]]
it.effect(
  "wildcard alone sees only accepted public changes, including a finalized legacy draft",
  () =>
    Effect.gen(function* () {
      const jazz = yield* Effect.acquireRelease(
        Effect.sync(() => createJazz({ app, permissions, store: memory() })),
        (store) => Effect.promise(() => store.close()),
      );
      const changes: Array<string | null> = [];
      const billing = yield* createScopedSynza({
        plans: [],
        storage: { type: "host", load: () => ({ jazz, app }) },
        provider: stripeProvider({
          client,
          account: "acct_one",
          livemode: false,
          webhookSecret: secret,
        }),
        on: {
          "*": ({ event }) => {
            if (event.name === "invoice.updated") changes.push(event.payload.invoice.description);
          },
        },
      });
      yield* billing.ready();
      const observer = yield* Effect.promise(() => jazz.createClient());
      const db = Jazz.fromDb(observer.db);
      const { synzaCustomerId } = yield* setup(db);
      yield* db.serializableTransaction((tx) =>
        tx.insert(invoices, {
          synzaCustomerId,
          stripeInvoiceId: "in_one",
          status: "draft",
          totalAmountMinorUnits: -100n,
          paidAmountMinorUnits: 20n,
          remainingAmountMinorUnits: 5n,
          currency: "usd",
          createdAt: new Date(0),
          periodStartAt: new Date(0),
          periodEndAt: new Date(0),
        }),
      );
      assert.strictEqual((yield* billing.listInvoices({ customerId: "org" })).total, 0);
      const send = Effect.fnUntraced(function* (
        type: string,
        created: number,
        changes: object = {},
      ) {
        const response = yield* billing.handler(request(type, created, changes));
        assert.strictEqual(response.status, 204);
      });
      yield* send("invoice.updated", 1, { status: "draft" });
      yield* send("invoice.updated", 2, { customer: "cus_unknown" });
      yield* send("invoice.updated", 3, { total: null });
      const rejected = yield* billing.handler(request("invoice.paid", 4, { parent: undefined }));
      assert.isAtLeast(rejected.status, 400);
      assert.isEmpty(changes);
      yield* send("invoice.finalized", 5);
      yield* send("invoice.updated", 7);
      yield* send("invoice.updated", 6, { description: "stale" });
      yield* send("invoice.paid", 7, { description: null });
      yield* send("invoice.paid", 7, { description: null });
      assert.deepStrictEqual(changes, ["Credit", null]);
      assert.strictEqual(
        (yield* billing.listInvoices({ customerId: "org" })).data[0].description,
        null,
      );
      // A legacy null status alone never established finalization.
      const [row] = yield* db.all(invoices);
      yield* db.serializableTransaction((tx) =>
        tx.update(invoices, row.id, { status: null, observedAt: null }),
      );
      const finalized = {
        status: null,
        description: null,
        status_transitions: { finalized_at: 5 },
      };
      yield* send("invoice.updated", 8, finalized);
      yield* send("invoice.updated", 9, finalized);
      assert.deepStrictEqual(changes, ["Credit", null, null]);
    }),
);

const client = stripeClient(() => assert.fail("Invoice display must not call Stripe"));
const secret = "whsec_invoice";

function expectedUpdate(total: bigint) {
  return {
    customerId: "org",
    invoice: {
      invoiceId: "in_one",
      number: "A",
      description: "Credit",
      hostedUrl: "https://invoice.test/a",
      status: "open",
      createdAt: new Date(1700000000000),
      periodStartAt: new Date(1699000000000),
      periodEndAt: new Date(1700000000000),
      currency: "usd",
      total,
      amountPaid: 20n,
      amountRemaining: 5n,
    },
  };
}

const setup = Effect.fnUntraced(function* (provided?: JazzDb) {
  const db = provided ?? (yield* memoryDatabase({ app, permissions }));
  const { id: synzaCustomerId } = yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_customer, { customerId: "org" }),
  );
  const mapping = yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_stripe_customer, {
      synzaCustomerId,
      stripeCustomerId: "cus_one",
    }),
  );
  const accepted: unknown[] = [];
  const deliver = (type: string, created: number, changes: object = {}, storage = db) =>
    webhookRequest(
      {
        db: storage,
        tables: app,
        stripe: client,
        catalog: { currency: "usd", entries: [] },
        mappings: catalogProvider({ db: storage, tables: app, stripe: client }).mappings,
      },
      { secret, livemode: false, account: "acct_one" },
      request(type, created, changes),
      ({ invoice }) =>
        Effect.sync(() => {
          accepted.push(invoice);
        }),
    );
  return { db, synzaCustomerId, mapping, deliver, accepted };
});

function request(type: string, created: number, changes: object = {}) {
  const body = JSON.stringify({
    object: "event",
    id: `evt_${type.replace(".", "_")}_${created}`,
    type,
    livemode: false,
    api_version: apiVersion,
    created,
    data: {
      object: {
        object: "invoice",
        id: "in_one",
        parent: null,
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
        ...changes,
      },
    },
  });
  const signature = client.webhooks.generateTestHeaderString({ payload: body, secret });
  return new Request("https://shop.test/synza/webhook", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body,
  });
}
