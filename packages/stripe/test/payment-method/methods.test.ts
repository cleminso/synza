import { assert, it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "synza/provider";

import { catalogProvider } from "#catalog/publication.ts";
import { customerProvider, syncCustomer } from "#customer/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { paymentMethods } from "#payment-method/observations.ts";
import { apiVersion } from "#setup/protocol.ts";
import { webhookRequest } from "#webhook/events.ts";

import { deleteCustomer } from "../../../synza/src/customer/operations.ts";
import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("retains malformed preference and instrument evidence privately", () =>
  Effect.gen(function* () {
    const { send, preference } = yield* observed();
    for (const delivery of [
      preference(1, "private!"),
      send("payment_method.updated", 2, { ...card, type: "private!" }),
    ]) {
      const error = yield* Effect.flip(delivery);
      if (error._tag !== "InvalidWebhookPayload" || error.reason._tag !== "ResourceShape")
        return assert.fail("Expected an invalid resource");
      const { cause } = error.reason;
      assert.isTrue(Redacted.isRedacted(cause));
      assert.isTrue(Schema.isSchemaError(Redacted.value(cause)));
    }
  }),
);

// @lat: [[webhookProcessing#Operator diagnostics]]
it.effect(
  "instrument diagnostics exclude card data and distinguish preference clearance from omission",
  () =>
    Effect.gen(function* () {
      const { db, send, preference, requests } = yield* observed();
      yield* send("payment_method.attached", 1, card);
      yield* preference(2, "pm_a");
      yield* preference(3, null);
      yield* preference(4, undefined);
      yield* preference(5, "pm_" + "x".repeat(300));
      const rows = yield* db.all(app.synza_stripe_webhook_event);
      assert.sameDeepMembers(
        rows.map(({ stripeEventId, payload }) => ({ stripeEventId, payload })),
        [
          { stripeEventId: "evt_1", payload: { type: "card", associated: true } },
          { stripeEventId: "evt_2", payload: { default_payment_method: "pm_a" } },
          { stripeEventId: "evt_3", payload: { default_payment_method: null } },
          { stripeEventId: "evt_4", payload: {} },
          { stripeEventId: "evt_5", payload: {} },
        ],
      );
      assert.isEmpty(requests);
    }),
);

// @lat: [[webhook#Supported events]]
it.effect("Stripe Customer edits update payment preference without changing host profiles", () =>
  Effect.gen(function* () {
    const { db, send, list } = yield* observed();
    const profile = db.one(app.synza_customer.where({ customerId: "org" }));
    const before = yield* profile;
    yield* send("payment_method.attached", 1, card);
    yield* send("customer.updated", 2, {
      object: "customer",
      id: "cus_org",
      name: "Stripe name",
      email: "stripe@example.test",
      invoice_settings: { default_payment_method: card.id },
    });
    assert.deepStrictEqual(yield* profile, before);
    assert.isTrue((yield* list)[0].isDefault);
  }),
);

// @lat: [[customer#Observe saved payment methods]]
it.effect("preference and instrument snapshots advance independently without Stripe reads", () =>
  Effect.gen(function* () {
    const { send, list, preference, requests } = yield* observed();
    yield* preference(10, "pm_a");
    assert.isEmpty(yield* list);
    yield* send("payment_method.updated", 1, card);
    yield* send("payment_method.automatically_updated", 3, card);
    yield* send("payment_method.attached", 2, { ...card, card: null });
    assert.deepStrictEqual(yield* list, [
      {
        paymentMethodId: "pm_a",
        isDefault: true,
        type: "card",
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 2,
        cardExpYear: 2030,
      },
    ]);
    yield* preference(12, "pm_a");
    yield* preference(11, null);
    yield* preference(20, undefined);
    assert.isTrue((yield* list)[0].isDefault);
    yield* preference(14, null);
    yield* preference(13, "pm_a");
    assert.isFalse((yield* list)[0].isDefault);
    yield* preference(14, "pm_a");
    assert.isTrue((yield* list)[0].isDefault);
    yield* send("payment_method.updated", 4, { ...card, card: null });
    assert.deepStrictEqual((yield* list)[0], {
      paymentMethodId: "pm_a",
      isDefault: true,
      type: "card",
      cardBrand: null,
      cardLast4: null,
      cardExpMonth: null,
      cardExpYear: null,
    });
    assert.isEmpty(requests);
  }),
);

// @lat: [[customer#Observe saved payment methods]]
it.effect(
  "unassociated updates cannot create owners or move an instrument; removal is terminal",
  () =>
    Effect.gen(function* () {
      const { db, send, list, requests, preference } = yield* observed();
      const owners = yield* db.all(app.synza_customer.orderBy("customerId", "asc"));
      const links = db.all(app.synza_stripe_customer.orderBy("synzaCustomerId", "asc"));
      const methods = db.all(
        app.synza_stripe_payment_method.orderBy("stripePaymentMethodId", "asc"),
      );
      const originalLinks = yield* links;
      yield* send("payment_method.attached", 1, { ...card, customer: "cus_unknown" });
      assert.isEmpty(yield* methods);
      assert.deepStrictEqual(yield* links, originalLinks);
      yield* send("payment_method.attached", 2, card);
      assert.isFalse((yield* list)[0].isDefault);
      yield* send("payment_method.attached", 2, { ...card, id: "pm_survivor" });
      yield* preference(2, "pm_a");
      yield* send("payment_method.attached", 2, { ...card, id: "pm_other", customer: "cus_other" });
      yield* send("customer.updated", 2, {
        object: "customer",
        id: "cus_other",
        invoice_settings: { default_payment_method: "pm_other" },
      });
      const beforeLinks = yield* links;
      const beforeMethods = yield* methods;
      const [org, other] = owners;
      assert.deepStrictEqual(
        beforeMethods.map((row) => [row.stripePaymentMethodId, row.synzaCustomerId]),
        [
          ["pm_a", org.id],
          ["pm_other", other.id],
          ["pm_survivor", org.id],
        ],
      );
      assert.sameDeepMembers(
        beforeLinks.map((row) => [row.synzaCustomerId, row.observedDefaultStripePaymentMethodId]),
        [
          [org.id, "pm_a"],
          [other.id, "pm_other"],
        ],
      );
      const failure = yield* Effect.flip(
        send("payment_method.updated", 3, { ...card, customer: "cus_other" }),
      );
      assert.strictEqual(failure._tag, "PaymentMethodConflict");
      const conflict = yield* Effect.flip(
        send("customer.updated", 4, {
          object: "customer",
          id: "cus_other",
          invoice_settings: { default_payment_method: card.id },
        }),
      );
      assert.strictEqual(conflict._tag, "PaymentMethodConflict");
      assert.deepStrictEqual(
        yield* db.all(app.synza_customer.orderBy("customerId", "asc")),
        owners,
      );
      assert.deepStrictEqual(yield* links, beforeLinks);
      assert.deepStrictEqual(yield* methods, beforeMethods);
      for (const id of ["pm_a", "pm_b"]) {
        yield* send("payment_method.detached", 1, { object: "payment_method", id, customer: null });
        yield* send("payment_method.attached", 5, { ...card, id });
      }
      assert.deepStrictEqual(yield* methods, beforeMethods.slice(1));
      assert.deepStrictEqual(yield* links, beforeLinks);
      assert.deepStrictEqual(
        (yield* list).map((row) => [row.paymentMethodId, row.isDefault]),
        [["pm_survivor", false]],
      );
      assert.isEmpty(requests);
    }),
);

// @lat: [[webhookProcessing#Retention and removal]]
it.effect("a competing detachment prevents a delayed first attachment", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { send, list } = yield* observed(right);
    const detached = send("payment_method.detached", 2, {
      object: "payment_method",
      id: card.id,
      customer: null,
    });
    yield* send("payment_method.attached", 1, card, beforeFirstCommit(left, detached));
    assert.isEmpty(yield* list);
    const receipts = yield* right.all(
      app.synza_stripe_webhook_event.where({ status: "processed" }),
    );
    assert.sameMembers(
      receipts.map((row) => row.eventType),
      ["payment_method.attached", "payment_method.detached"],
    );
  }),
);

// @lat: [[customerLifecycle#Provider association]]
it.effect(
  "a concurrent preference update preserves ownership and late events cannot follow a reused ID",
  () =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { preference, requests } = yield* observed(right);
      const [org] = yield* left.all(app.synza_customer.where({ customerId: "org" }));
      const calls: string[] = [];
      const stripe = stripeClient((method, path) => {
        calls.push(`${method} ${path}`);
        return Response.json({ object: "customer", id: "cus_org", deleted: method === "DELETE" });
      });
      yield* syncCustomer(
        { db: beforeFirstCommit(left, preference(10, "pm_a")), tables: app, stripe },
        org,
      );
      const [mapping] = yield* right.all(
        app.synza_stripe_customer.where({ synzaCustomerId: org.id }),
      );
      assert.deepInclude(mapping, {
        stripeCustomerId: "cus_org",
        observedDefaultStripePaymentMethodId: "pm_a",
      });
      yield* deleteCustomer(
        {
          db: left,
          tables: app,
          provider: { customer: customerProvider({ db: left, tables: app, stripe }) },
        },
        { id: "org" },
      );
      const replacement = yield* saveCustomer(left, app, { id: "org" });
      yield* preference(20, "pm_late");
      assert.isEmpty(
        yield* right.all(app.synza_stripe_customer.where({ synzaCustomerId: replacement.id })),
      );
      assert.isEmpty(
        yield* right.all(app.synza_stripe_customer.where({ stripeCustomerId: "cus_org" })),
      );
      assert.deepStrictEqual(calls, ["POST /v1/customers/cus_org", "DELETE /v1/customers/cus_org"]);
      assert.isEmpty(requests);
    }),
);

// @lat: [[customerLifecycle#Provider association]]
it.effect("rejects competing Stripe owners and ignores a link without a native Customer", () =>
  Effect.gen(function* () {
    const { db, send, org, requests } = yield* observed();
    const links = app.synza_stripe_customer;
    const [owner] = yield* db.all(links.where({ synzaCustomerId: org.id }));
    const [other] = yield* db.all(app.synza_customer.where({ customerId: "other" }));
    const duplicate = yield* billingTransaction(db, (tx) =>
      tx.insert(links, { synzaCustomerId: other.id, stripeCustomerId: card.customer }),
    );
    const failure = yield* Effect.flip(send("payment_method.attached", 1, card));
    if (failure._tag !== "CustomerMappingConflict")
      return assert.fail("Expected ambiguous ownership");
    assert.strictEqual(failure.reason, "MultipleOwners");
    assert.sameMembers([...(failure.mappingIds ?? [])], [owner.id, duplicate.id]);
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* tx.delete(links, duplicate.id);
        yield* tx.delete(app.synza_customer, org.id);
      }),
    );
    yield* send("payment_method.attached", 2, card);
    assert.isEmpty(yield* db.all(app.synza_stripe_payment_method));
    assert.deepStrictEqual(yield* db.all(links.where({ synzaCustomerId: org.id })), [owner]);
    assert.isEmpty(requests);
  }),
);

// @lat: [[billingApi#Financial query pagination]]
it.effect("counts all methods and checks preference conflicts even past the last page", () =>
  Effect.gen(function* () {
    const { db, send, preference, page, org, requests } = yield* observed();
    yield* send("payment_method.attached", 1, { ...card, id: "pm_b" });
    yield* send("payment_method.attached", 2, card);
    yield* preference(3, "pm_b");
    const second = yield* page(1, 1);
    assert.strictEqual(second.total, 2);
    assert.lengthOf(second.data, 1);
    assert.deepInclude(second.data[0], { paymentMethodId: "pm_b", isDefault: true });
    assert.deepStrictEqual(yield* page(1, 2), { data: [], total: 2 });
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_customer, {
        synzaCustomerId: org.id,
        stripeCustomerId: "cus_extra",
      }),
    );
    assert.strictEqual((yield* Effect.flip(page(1, 2)))._tag, "PaymentMethodConflict");
    assert.isEmpty(requests);
  }),
);

// @lat: [[billingApi#Financial query pagination]]
it.effect("pages method details in Jazz when the total fills two count batches", () =>
  Effect.gen(function* () {
    const { db, org, requests } = yield* observed();
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        for (let i = 0; i < 512; i++)
          yield* tx.insert(app.synza_stripe_payment_method, {
            synzaCustomerId: org.id,
            stripePaymentMethodId: `pm_${String(i).padStart(3, "0")}`,
            type: "card",
            observedAt: new Date(0),
          });
      }),
    );
    let details = 0;
    const page = yield* billingTransaction(db, (tx) =>
      paymentMethods(
        app,
        {
          ...tx,
          all: (query, options) =>
            Effect.map(tx.all(query, options), (rows) => {
              for (const row of rows)
                if (typeof row === "object" && row && "stripePaymentMethodId" in row) details++;
              return rows;
            }),
        },
        org.id,
        2,
        511,
      ),
    );
    assert.strictEqual(page.total, 512);
    assert.deepStrictEqual(
      page.data.map((row) => row.paymentMethodId),
      ["pm_511"],
    );
    assert.strictEqual(details, 1);
    assert.isEmpty(requests);
  }),
);

const card = {
  object: "payment_method",
  id: "pm_a",
  type: "card",
  customer: "cus_org",
  card: { brand: "visa", last4: "4242", exp_month: 2, exp_year: 2030 },
};

const observed = Effect.fnUntraced(function* (provided?: JazzDb) {
  const db = provided ?? (yield* memoryDatabase({ app, permissions }));
  for (const id of ["org", "other"]) yield* saveCustomer(db, app, { id });
  const owners = yield* db.all(app.synza_customer);
  for (const owner of owners)
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_customer, {
        synzaCustomerId: owner.id,
        stripeCustomerId: `cus_${owner.customerId}`,
      }),
    );
  const [org] = yield* db.all(app.synza_customer.where({ customerId: "org" }));
  const requests: string[] = [];
  const stripe = stripeClient((method, path) => {
    requests.push(`${method} ${path}`);
    throw new Error("Unexpected Stripe request");
  });
  const webhook = { account: "acct_test", livemode: false, secret: "whsec_test" };
  let sequence = 0;
  function send(type: string, created: number, object: unknown, storage = db) {
    const payload = JSON.stringify({
      object: "event",
      id: `evt_${++sequence}`,
      type,
      created,
      api_version: apiVersion,
      livemode: false,
      data: { object },
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhook.secret });
    return webhookRequest(
      {
        db: storage,
        tables: app,
        stripe,
        catalog: { currency: "usd", entries: [] },
        mappings: catalogProvider({ db: storage, tables: app, stripe }).mappings,
      },
      webhook,
      new Request("https://shop.test/synza/webhook", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body: payload,
      }),
      () => Effect.die("Payment observations must not trigger host notifications"),
    );
  }
  const page = (limit: number, offset: number) =>
    billingTransaction(db, (tx) => paymentMethods(app, tx, org.id, limit, offset));
  return {
    db,
    org,
    page,
    requests,
    send,
    list: page(50, 0).pipe(Effect.map(({ data }) => data)),
    preference: (created: number, value: string | null | undefined) =>
      send("customer.updated", created, {
        object: "customer",
        id: "cus_org",
        invoice_settings: { default_payment_method: value },
      }),
  };
});
