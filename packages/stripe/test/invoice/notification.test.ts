import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { consumeInvoiceObservation } from "#invoice/consumeNotification.ts";
import { makeStripeProcessor } from "#setup/stripe.processor.ts";
import { startSynzaRuntime } from "#test/synza/synza.runtime.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  emptyWebhookWork,
  openWebhookStore,
  startStripeBilling,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import { makeInvoicePaidTransport, seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";
import { boundary } from "../fixtures/scheduledFree.fixture.ts";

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
  it.effect(
    "acknowledges two signed renewal lines but blocks processing before provider or billing effects",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        yield* TestClock.setTime(boundary);
        const transport = makeInvoicePaidTransport(seed);
        const options = optionsFor(db, transport.httpClient);
        const before = yield* billingState(db);
        const eventId = "evt_two_line_renewal";
        const invoice = {
          ...transport.invoice,
          lines: {
            object: "list",
            has_more: false,
            data: [transport.line, { ...transport.line, id: "il_renewal_second" }],
          },
        };
        const invoiceLines = [...seed.input.invoiceLines, ...seed.input.invoiceLines];
        const ingress = makeStripeWebhookIngress(options);
        assert.strictEqual(
          (yield* ingress(signedRequest("invoice.paid", invoice, eventId))).status,
          200,
        );
        const received = yield* billingState(db);
        assert.lengthOf(received.webhookEvents, 1);
        assert.strictEqual(received.webhookEvents[0]!.status, "pending");
        assert.deepInclude(received.webhookEvents[0]!, {
          ...seed.input,
          eventId,
          invoiceLines,
        });
        assert.deepStrictEqual(received.webhookEvents[0]!.invoiceLines, invoiceLines);
        assert.isEmpty(transport.requests);

        const processor = yield* makeStripeProcessor(options);
        yield* startSynzaRuntime(processor);
        yield* Stream.runHead(
          db
            .stream(app.synza_stripe_webhook_event.where({ eventId }))
            .pipe(
              Stream.filter(
                (rows) => rows[0]?.status === "blocked" || rows[0]?.status === "processed",
              ),
            ),
        );
        const after = yield* billingState(db);
        const receipt = after.webhookEvents[0]!;
        assert.strictEqual(receipt.status, "blocked");
        assert.strictEqual(receipt.blockedReason, "evidence_unavailable");
        assert.strictEqual(receipt.attemptCount, 1);
        assert.isNull(receipt.processedAt);
        assert.isNull(receipt.claimId);
        assert.deepInclude(receipt, { ...seed.input, eventId, invoiceLines });
        assert.deepStrictEqual(receipt.invoiceLines, invoiceLines);
        assert.deepStrictEqual({ ...after, webhookEvents: before.webhookEvents }, before);
        assert.isEmpty(transport.requests);
      }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect(
    "processes a minimal signed draft deletion without creating a projection or allowing stale restore",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        const transport = makeInvoicePaidTransport(seed);
        Object.assign(transport.invoice, draftInvoice(transport.invoice));
        const options = optionsFor(db, transport.httpClient);
        const ingress = makeStripeWebhookIngress(options);
        const before = yield* billingState(db);
        const deletedInvoice = {
          id: transport.invoice.id,
          object: "invoice",
          customer: seed.stripeCustomerId,
          status: "draft",
        };
        assert.strictEqual(
          (yield* ingress(
            signedRequest("invoice.deleted", deletedInvoice, "evt_minimal_draft_deletion"),
          )).status,
          200,
        );
        yield* consume(options, "evt_minimal_draft_deletion");
        const deleted = yield* billingState(db);
        assert.isEmpty(deleted.stripeInvoices);
        assertNoAccessChange(before, deleted);
        assert.deepStrictEqual(deleted.customers, before.customers);
        assert.isEmpty(transport.requests);

        for (const type of ["invoice.created", "invoice.updated"] as const) {
          const eventId = `evt_minimal_delete_stale_${type}`;
          assert.strictEqual(
            (yield* ingress(signedRequest(type, transport.invoice, eventId))).status,
            200,
          );
          yield* consume(options, eventId);
          const after = yield* billingState(db);
          assert.isEmpty(after.stripeInvoices);
          assertNoAccessChange(before, after);
          assert.deepStrictEqual(after.customers, before.customers);
        }
      }),
  );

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
              shape === "unit"
                ? [transport.line]
                : shape === "quantity2"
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
        if (shape === "unit") {
          assert.strictEqual(received.webhookEvents[0]!.kind, "upgrade");
          assert.deepStrictEqual(received.webhookEvents[0]!.upgradeLines, [
            {
              subscriptionItemId: seed.subscriptionItemId,
              proration: false,
              periodStartsAt: transport.line.period.start,
              periodEndsAt: transport.line.period.end,
            },
          ]);
        } else assert.strictEqual(received.webhookEvents[0]!.kind, "invoice");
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
            Effect.sync(() =>
              createJazz({ app, permissions, store: sqlite({ path: directory, blobs: "sqlite" }) }),
            ),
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
            assert.deepInclude(received.webhookEvents[0]!, {
              ...emptyWebhookWork,
              kind: "invoice",
              eventId: "evt_delete_first",
              type: "invoice.deleted",
              apiVersion: stripeApiVersion,
              ...destination,
              stripeCustomerId: seed.stripeCustomerId,
              invoiceId: invoice.id,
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
            assert.isEmpty(deleted.stripeInvoices);
            const marker = deleted.webhookEvents[0]!;
            assert.strictEqual(marker.type, "invoice.deleted");
            assert.strictEqual(marker.invoiceId, retained.invoice.id);
            assertCompactedWebhookWork(marker);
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
        assert.deepInclude(rows[0]!, {
          ...emptyWebhookWork,
          kind: "invoice",
          eventId,
          type,
          apiVersion: stripeApiVersion,
          ...destination,
          stripeCustomerId: seed.stripeCustomerId,
          invoiceId: invoice.id,
        });
      }
      assert.isEmpty((yield* billingState(db)).stripeInvoices);
      assert.isEmpty(transport.requests);
    }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect("retains the invoice identity when an observed draft is deleted", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      Object.assign(transport.invoice, { status: "draft", amount_paid: 0, amount_remaining: 2000 });
      const options = optionsFor(db, transport.httpClient);
      const ingress = makeStripeWebhookIngress(options);
      const before = yield* billingState(db);
      assert.strictEqual(
        (yield* ingress(signedRequest("invoice.updated", transport.invoice, "evt_before_delete")))
          .status,
        200,
      );
      yield* consume(options, "evt_before_delete");
      const observed = (yield* billingState(db)).stripeInvoices[0]!;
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
      assert.deepStrictEqual(
        {
          ...deleted,
          $deletedAt: observed.$deletedAt,
          observationRevision: observed.observationRevision,
          updatedAt: observed.updatedAt,
        },
        observed,
      );
      assert.strictEqual(transport.requests.length, requests);
      assertNoAccessChange(before, after);
    }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect("redelivers native invoicePaid work without replacing its work or active claim", () =>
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
      assert.deepInclude(before.webhookEvents[0]!, seed.input);
      const invoice = {
        ...transport.invoice,
        lines: { object: "list", has_more: false, data: [transport.line] },
      };
      const ingress = makeStripeWebhookIngress(options);
      assert.strictEqual(
        (yield* ingress(signedRequest("invoice.paid", invoice, seed.input.eventId))).status,
        200,
      );
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.isEmpty(transport.requests);
    }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect("rejects signed deletion snapshots with a non-draft status before receipt", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const transport = makeInvoicePaidTransport(seed);
      const options = optionsFor(db, transport.httpClient);
      const ingress = makeStripeWebhookIngress(options);
      const invoice = draftInvoice(transport.invoice);
      const before = yield* billingState(db);
      for (const [index, invalid] of [{ ...invoice, status: "open" }].entries()) {
        assert.strictEqual(
          (yield* ingress(signedRequest("invoice.deleted", invalid, `evt_invalid_delete_${index}`)))
            .status,
          400,
        );
        assert.deepStrictEqual(yield* billingState(db), before);
      }
      assert.isEmpty(transport.requests);
    }),
  );
});
