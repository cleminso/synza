import { assert, describe, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripeApiVersion } from "../../src/internal/stripeRequest.ts";
import { consumeInvoiceObservation } from "../../src/webhook/consumeInvoiceObservation.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveWebhookEvent.ts";
import { claimWebhookEvent } from "../../src/webhook/webhookAttempts.ts";
import { makeStripeWebhookIngress } from "../../src/webhook/webhook.ingress.ts";
import { startStripeBilling } from "../../src/setup/stripe.runtime.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import { makeInvoicePaidTransport, seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/webhook.fixture.ts";

const signingSecret = "whsec_invoice_observation_fixture";
const destination = { accountId: "acct_local", livemode: false };

function signedRequest(type: string, object: unknown, eventId: string) {
  const payload = JSON.stringify({
    id: eventId,
    object: "event",
    type,
    api_version: stripeApiVersion,
    livemode: false,
    data: { object },
  });
  return new Request("https://example.test/synza/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret: signingSecret,
      }),
    },
    body: payload,
  });
}

function optionsFor(db: JazzDb, httpClient: Stripe.HttpClient) {
  return {
    db,
    tables: app,
    apiKey: "unused_test_key",
    signingSecret,
    destination,
    stripeConfig: { httpClient, maxNetworkRetries: 0 },
  };
}

const consume = Effect.fnUntraced(function* (
  options: ReturnType<typeof optionsFor>,
  eventId: string,
) {
  const rows = yield* options.db.all(app.synza_stripe_webhook_event.where({ eventId }));
  assert.lengthOf(rows, 1);
  const claim = yield* claimWebhookEvent(options, { eventRowId: rows[0]!.id });
  assert(claim);
  yield* consumeInvoiceObservation(options, claim);
  const completed = yield* options.db.all(app.synza_stripe_webhook_event.where({ eventId }));
  assert.strictEqual(completed[0]!.status, "processed");
  assert.isNotNull(completed[0]!.processedAt);
});

function draftInvoice(invoice: ReturnType<typeof makeInvoicePaidTransport>["invoice"]) {
  return {
    ...invoice,
    parent: null,
    billing_reason: "manual",
    status: "draft",
    number: "DRAFT-RETAINED",
    description: "Deleted draft summary",
    hosted_invoice_url: "https://invoice.example.test/draft",
    amount_paid: 0,
    amount_remaining: invoice.total,
  };
}

function assertNoAccessChange(
  before: Effect.Success<ReturnType<typeof billingState>>,
  after: Effect.Success<ReturnType<typeof billingState>>,
) {
  assert.deepStrictEqual(after.subscriptions, before.subscriptions);
  assert.deepStrictEqual(after.entitlements, before.entitlements);
  assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
  assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
}

describe("Signed invoice observation ingress", () => {
  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect.each(
    (["unit", "quantity2", "invoiceItem", "paginated"] as const).flatMap((shape) =>
      ["invoice.updated", "invoice.paid"].map((type) => ({ shape, type })),
    ),
  )(
    "observes an external subscription update without a retained Synza upgrade: $type $shape",
    ({ shape, type }) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        Object.assign(transport.invoice, { billing_reason: "subscription_update" });
        const options = optionsFor(db, transport.httpClient);
        const before = yield* billingState(db);
        const invoice = {
          ...transport.invoice,
          parent: {
            ...transport.invoice.parent,
            subscription_details: {
              ...transport.invoice.parent.subscription_details,
              metadata: { ...transport.invoice.parent.subscription_details.metadata },
            },
          },
          lines: {
            object: "list",
            data:
              shape === "quantity2"
                ? [{ ...transport.line, quantity: 2 }]
                : shape === "invoiceItem"
                  ? [{ ...transport.line, parent: { type: "invoice_item_details" } }]
                  : [],
            has_more: shape === "paginated",
          },
        };
        const ingress = makeStripeWebhookIngress(options);
        assert.strictEqual(
          (yield* ingress(signedRequest(type, invoice, "evt_external_update"))).status,
          200,
        );
        const received = yield* billingState(db);
        // Applicability is decided from retained correlation during consumption,
        // not by selecting another receipt.
        if (shape === "unit")
          assert.strictEqual(received.webhookEvents[0]!.processingInput?.kind, "upgrade");
        else
          assert.strictEqual(received.webhookEvents[0]!.processingInput?.kind, "invoice");
        yield* startStripeBilling({
          ...options,
          approvedReturnOrigins: ["https://example.test"],
        });
        yield* db
          .stream(app.synza_stripe_webhook_event.where({ eventId: "evt_external_update" }))
          .pipe(
            Stream.filter((rows) => rows[0]?.status === "processed"),
            Stream.take(1),
            Stream.runCollect,
          );
        const after = yield* billingState(db);
        assert.lengthOf(after.stripeInvoices, 1);
        assert.strictEqual(after.stripeInvoices[0]!.invoiceId, invoice.id);
        assert.strictEqual(after.stripeInvoices[0]!.customerId, seed.customerRowId);
        assert.isNull(after.stripeInvoices[0]!.lineEvidence);
        assertNoAccessChange(before, after);
        assert.isTrue(transport.requests.every((request) => request.method === "GET"));
        assert.isFalse(transport.requests.some((request) => request.path.includes("/v1/charges/")));
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  // Reopen real SQLite after receipt, before startup discovery. Only startup
  // destination reads are allowed; deletion never requires provider invoice reads.
  it.effect(
    "recovers deletion before creation and retains its tombstone across SQLite reopen",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "synza-invoice-observation-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const open = Effect.fnUntraced(function* () {
          const backend = yield* Effect.acquireRelease(
            Effect.sync(() => createJazz({ app, permissions, store: sqlite({ path: directory }) })),
            (value) => Effect.promise(() => value.close()),
          );
          yield* Effect.promise(() => backend.ready());
          return Jazz.fromDb(backend.db);
        });
        let providerCalls = 0;
        const noProvider = Stripe.createFetchHttpClient(async (input) => {
          const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
          if (path === "/v1/account") return Response.json({ id: destination.accountId });
          if (path === "/v1/balance") return Response.json({ livemode: destination.livemode });
          providerCalls++;
          throw new Error("Deletion and tombstones must not read Stripe.");
        });
        const retained = yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* open();
            const seed = yield* seedInvoicePaid(db);
            const invoice = draftInvoice(makeInvoicePaidTransport(seed).invoice);
            const options = optionsFor(db, noProvider);
            const ingress = makeStripeWebhookIngress(options);
            const before = yield* billingState(db);
            assert.strictEqual(
              (yield* ingress(signedRequest("invoice.deleted", invoice, "evt_delete_first")))
                .status,
              200,
            );
            const received = yield* billingState(db);
            assert.isEmpty(received.stripeInvoices);
            assert.strictEqual(received.webhookEvents[0]!.status, "pending");
            assert.deepStrictEqual(received.webhookEvents[0]!.processingInput, {
              version: 1,
              kind: "invoice",
              webhookIdentities: {
                eventId: "evt_delete_first",
                type: "invoice.deleted",
                apiVersion: stripeApiVersion,
                ...destination,
                stripeCustomerId: seed.stripeCustomerId,
              },
              invoiceId: invoice.id,
              deletedInvoice: {
                number: invoice.number,
                description: invoice.description,
                hostedUrl: invoice.hosted_invoice_url,
                createdAt: invoice.created,
                periodStartAt: invoice.period_start,
                periodEndAt: invoice.period_end,
                currency: invoice.currency,
                total: invoice.total,
                amountPaid: invoice.amount_paid,
                amountRemaining: invoice.amount_remaining,
              },
            });
            return { before, received, invoice };
          }),
        );

        const accepted = yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* open();
            assert.deepStrictEqual(yield* billingState(db), retained.received);
            const options = optionsFor(db, noProvider);
            yield* startStripeBilling({
              ...options,
              approvedReturnOrigins: ["https://example.test"],
            });
            yield* db
              .stream(app.synza_stripe_webhook_event.where({ eventId: "evt_delete_first" }))
              .pipe(
                Stream.filter((rows) => rows[0]?.status === "processed"),
                Stream.take(1),
                Stream.runCollect,
              );
            const deleted = yield* billingState(db);
            assert.lengthOf(deleted.stripeInvoices, 1);
            const row = deleted.stripeInvoices[0]!;
            assert.instanceOf(row.$deletedAt, Date);
            assert.strictEqual(row.invoiceId, retained.invoice.id);
            assert.strictEqual(row.number, retained.invoice.number);
            assert.strictEqual(row.description, retained.invoice.description);
            assert.strictEqual(row.hostedUrl, retained.invoice.hosted_invoice_url);
            assert.deepStrictEqual(row.createdAt, new Date(retained.invoice.created * 1000));
            assert.deepStrictEqual(
              row.periodStartAt,
              new Date(retained.invoice.period_start * 1000),
            );
            assert.deepStrictEqual(row.periodEndAt, new Date(retained.invoice.period_end * 1000));
            assert.strictEqual(row.status, "draft");
            assert.strictEqual(row.currency, retained.invoice.currency);
            assert.strictEqual(row.total, BigInt(retained.invoice.total));
            assert.strictEqual(row.amountPaid, 0n);
            assert.strictEqual(row.amountRemaining, BigInt(retained.invoice.amount_remaining));
            // Unknown allocations are not an observed empty allocation list.
            assert.isNull(row.paymentSummaries);
            assert.isNull(row.lineEvidence);
            assertNoAccessChange(retained.before, deleted);
            return deleted;
          }),
        );

        const db = yield* open();
        assert.deepStrictEqual(yield* billingState(db), accepted);
        const options = optionsFor(db, noProvider);
        const ingress = makeStripeWebhookIngress(options);
        for (const type of ["invoice.created", "invoice.updated"] as const) {
          const eventId = `evt_stale_${type}`;
          assert.strictEqual(
            (yield* ingress(signedRequest(type, retained.invoice, eventId))).status,
            200,
          );
          yield* consume(options, eventId);
          const staleAccepted = yield* billingState(db);
          assert.deepStrictEqual(staleAccepted.stripeInvoices, accepted.stripeInvoices);
          assert.strictEqual(
            (yield* ingress(signedRequest(type, retained.invoice, eventId))).status,
            200,
          );
          assert.deepStrictEqual(yield* billingState(db), staleAccepted);
        }
        const beforeRedelivery = yield* billingState(db);
        assert.strictEqual(
          (yield* ingress(signedRequest("invoice.deleted", retained.invoice, "evt_delete_first")))
            .status,
          200,
        );
        assert.deepStrictEqual(yield* billingState(db), beforeRedelivery);
        assertNoAccessChange(retained.before, beforeRedelivery);
        assert.strictEqual(providerCalls, 0);
      }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect("routes selected invoice snapshots without purchase metadata to observation work", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      const ingress = makeStripeWebhookIngress(optionsFor(db, transport.httpClient));
      const invoice = { ...transport.invoice, parent: null, metadata: {} };
      for (const type of [
        "invoice.created",
        "invoice.updated",
        "invoice.finalized",
        "invoice.paid",
        "invoice.payment_failed",
        "invoice.voided",
        "invoice.marked_uncollectible",
      ] as const) {
        const eventId = `evt_generic_${type}`;
        assert.strictEqual((yield* ingress(signedRequest(type, invoice, eventId))).status, 200);
        const rows = yield* db.all(app.synza_stripe_webhook_event.where({ eventId }));
        assert.lengthOf(rows, 1);
        assert.strictEqual(rows[0]!.status, "pending");
        assert.deepStrictEqual(rows[0]!.processingInput, {
          version: 1,
          kind: "invoice",
          webhookIdentities: {
            eventId,
            type,
            apiVersion: stripeApiVersion,
            ...destination,
            stripeCustomerId: seed.stripeCustomerId,
          },
          invoiceId: invoice.id,
          deletedInvoice: null,
        });
      }
      assert.isEmpty((yield* billingState(db)).stripeInvoices);
      assert.isEmpty(transport.requests);
    }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect("preserves an observed empty allocation collection when a draft is deleted", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      Object.assign(transport.invoice, { status: "draft", amount_paid: 0, amount_remaining: 2000 });
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "draft-observation",
        makeRequest: async (...args) => {
          const response = await transport.httpClient.makeRequest(...args);
          if (new URL(args[2], "https://stripe.invalid").pathname !== "/v1/invoice_payments")
            return response;
          return {
            ...response,
            toJSON: async () => ({
              object: "list",
              data: [],
              has_more: false,
              url: "/v1/invoice_payments",
            }),
          };
        },
      };
      const options = optionsFor(db, httpClient);
      const ingress = makeStripeWebhookIngress(options);
      const before = yield* billingState(db);
      assert.strictEqual(
        (yield* ingress(signedRequest("invoice.updated", transport.invoice, "evt_before_delete")))
          .status,
        200,
      );
      yield* consume(options, "evt_before_delete");
      const observed = (yield* billingState(db)).stripeInvoices[0]!;
      assert.deepStrictEqual(observed.paymentSummaries, []);
      const requests = transport.requests.length;
      const invoice = draftInvoice(transport.invoice);
      assert.strictEqual(
        (yield* ingress(signedRequest("invoice.deleted", invoice, "evt_delete_existing"))).status,
        200,
      );
      yield* consume(options, "evt_delete_existing");
      const after = yield* billingState(db);
      const deleted = after.stripeInvoices[0]!;
      assert.strictEqual(deleted.id, observed.id);
      assert.instanceOf(deleted.$deletedAt, Date);
      assert.deepStrictEqual(deleted.paymentSummaries, observed.paymentSummaries);
      assert.deepStrictEqual(deleted.lineEvidence, observed.lineEvidence);
      assert.strictEqual(transport.requests.length, requests);
      assertNoAccessChange(before, after);
    }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect(
    "resolves an invoice-only paid allocation snapshot and reads every allocation page without charges",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const allocationPages: string[] = [];
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "invoice-observation-paginated",
          makeRequest: async (...args) => {
            const response = await transport.httpClient.makeRequest(...args);
            const url = new URL(args[2], "https://stripe.invalid");
            if (url.pathname !== "/v1/invoice_payments") return response;
            const cursor = url.searchParams.get("starting_after");
            allocationPages.push(cursor ?? "first");
            const page = {
              object: "list",
              url: url.pathname,
              has_more: cursor === null,
              data: [
                {
                  ...transport.payment,
                  id: cursor === null ? "inpay_first" : "inpay_second",
                  amount_paid: cursor === null ? 1300 : 700,
                  payment: {
                    type: "payment_record",
                    payment_record: cursor === null ? "pyr_first" : "pyr_second",
                  },
                },
              ],
            };
            return {
              ...response,
              getRawResponse: () => page,
              toJSON: async () => page,
            };
          },
        };
        const options = optionsFor(db, httpClient);
        const ingress = makeStripeWebhookIngress(options);
        const before = yield* billingState(db);
        const snapshot = {
          id: "inpay_first",
          object: "invoice_payment",
          invoice: seed.input.invoiceId,
          livemode: false,
          status: "paid",
        };
        assert.strictEqual(
          (yield* ingress(signedRequest("invoice_payment.paid", snapshot, "evt_allocation_paid")))
            .status,
          200,
        );
        assert.isEmpty(transport.requests);
        const received = yield* billingState(db);
        assert.deepStrictEqual(received.webhookEvents[0]!.processingInput, {
          version: 1,
          kind: "invoice",
          webhookIdentities: {
            eventId: "evt_allocation_paid",
            type: "invoice_payment.paid",
            apiVersion: stripeApiVersion,
            ...destination,
            stripeCustomerId: null,
          },
          invoiceId: seed.input.invoiceId,
          deletedInvoice: null,
        });
        yield* consume(options, "evt_allocation_paid");
        const after = yield* billingState(db);
        assert.lengthOf(after.stripeInvoices, 1);
        const invoice = after.stripeInvoices[0]!;
        assert.strictEqual(invoice.customerId, seed.customerRowId);
        assert.strictEqual(invoice.invoiceId, seed.input.invoiceId);
        assert.strictEqual(invoice.amountPaid, 2000n);
        assert.deepStrictEqual(invoice.paymentSummaries, [
          {
            invoicePaymentId: "inpay_first",
            paymentType: "payment_record",
            paymentId: "pyr_first",
            status: "paid",
            amountPaid: "1300",
          },
          {
            invoicePaymentId: "inpay_second",
            paymentType: "payment_record",
            paymentId: "pyr_second",
            status: "paid",
            amountPaid: "700",
          },
        ]);
        assert.deepStrictEqual(allocationPages, ["first", "inpay_first"]);
        assert.isTrue(transport.requests.every(({ method }) => method === "GET"));
        assert.isFalse(
          transport.requests.some(({ path }) =>
            new URL(path, "https://stripe.invalid").pathname.startsWith("/v1/charges"),
          ),
        );
        assertNoAccessChange(before, after);
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect(
    "redelivers a version-one invoicePaid receipt without replacing its work or active claim",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const options = optionsFor(db, transport.httpClient);
        const receipt = yield* receiveWebhookEvent(options, seed.input);
        const claim = yield* claimWebhookEvent(options, { eventRowId: receipt.eventRowId });
        assert(claim);
        const before = yield* billingState(db);
        assert.strictEqual(before.webhookEvents[0]!.status, "processing");
        assert.deepStrictEqual(before.webhookEvents[0]!.processingInput, {
          ...seed.input,
          lines: [...seed.input.lines],
        });
        const invoice = {
          ...transport.invoice,
          lines: { object: "list", has_more: false, data: [transport.line] },
        };
        const ingress = makeStripeWebhookIngress(options);
        assert.strictEqual(
          (yield* ingress(
            signedRequest("invoice.paid", invoice, seed.input.webhookIdentities.eventId),
          )).status,
          200,
        );
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.isEmpty(transport.requests);
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect(
    "rejects signed deletion snapshots with missing amounts or a non-draft status before receipt",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        const options = optionsFor(db, transport.httpClient);
        const ingress = makeStripeWebhookIngress(options);
        const invoice = draftInvoice(transport.invoice);
        const missingAmounts = {
          ...invoice,
          total: undefined,
          amount_paid: undefined,
          amount_remaining: undefined,
        };
        const before = yield* billingState(db);
        for (const [index, invalid] of [missingAmounts, { ...invoice, status: "open" }].entries()) {
          assert.strictEqual(
            (yield* ingress(
              signedRequest("invoice.deleted", invalid, `evt_invalid_delete_${index}`),
            )).status,
            400,
          );
          assert.deepStrictEqual(yield* billingState(db), before);
        }
        assert.isEmpty(transport.requests);
      }),
  );
});
