import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import Stripe from "stripe";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  startStripeBilling,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import { scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

const signingSecret = "whsec_upgrade_restart_fixture";
const webhookRequest = (invoice: unknown, eventId: string) => {
  const payload = JSON.stringify({
    id: eventId,
    object: "event",
    type: "invoice.paid",
    api_version: stripeApiVersion,
    livemode: false,
    data: { object: invoice },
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
};

describe("Assembled upgrade recovery", () => {
  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect("accepts a signed upgrade once after SQLite reopen without purchase reentry", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-upgrade-restart-"))),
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
      const retained = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open();
          const seed = yield* seedUpgradePurchase(db);
          yield* TestClock.setTime(scheduledAt);
          const transport = makeUpgradeTransport(seed);
          const original = yield* billingState(db);
          const result = yield* subscribe(
            {
              db,
              tables: app,
              apiKey: "unused_test_key",
              approvedReturnOrigins: ["https://example.test"],
              stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
            },
            {
              customerId: seed.customerId,
              planId: "higher",
              requestKey: seed.requestKey,
              successUrl: "https://example.test/success",
              cancelUrl: "https://example.test/cancel",
            },
          );
          assert.strictEqual(result.status, "interaction_required");
          assert.strictEqual(result.invoice?.providerInvoiceId, transport.invoice.id);
          assert.lengthOf(transport.upgrades, 1);
          transport.pay();
          transport.apply();
          const input = upgradeInput(seed, transport);
          const invoice = {
            ...transport.invoice,
            lines: { object: "list", has_more: false, data: transport.lines },
          };
          const requests = transport.requests.length;
          const ingress = makeStripeWebhookIngress({
            db,
            tables: app,
            apiKey: "unused_test_key",
            signingSecret,
            destination: { accountId: "acct_local", livemode: false },
            stripeConfig: { httpClient: transport.httpClient },
          });
          assert.strictEqual((yield* ingress(webhookRequest(invoice, input.eventId))).status, 200);
          assert.strictEqual(transport.requests.length, requests);
          const before = yield* billingState(db);
          assert.lengthOf(before.webhookEvents, 1);
          assert.strictEqual(before.webhookEvents[0]!.status, "pending");
          // Invoice parent metadata retains the original request. Exact retained
          // invoice binding is sufficient without a continuation request key.
          const { kind, ...inputFields } = input;
          assert.deepInclude(before.webhookEvents[0]!, {
            ...inputFields,
            workKind: kind,
            requestKey: null,
          });
          assert.deepStrictEqual(before.entitlements, original.entitlements);
          assert.strictEqual(
            before.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
            "assigned",
          );
          return { seed, original, before, invoice, input };
        }),
      );

      const db = yield* open();
      assert.deepStrictEqual(yield* billingState(db), retained.before);
      const transport = makeUpgradeTransport(retained.seed);
      const operation = retained.before.stripeSubscriptions.find(
        (row) => row.id === retained.seed.operationId,
      )!;
      const request = operation.action!;
      const metadata = yield* Schema.decodeUnknownEffect(
        Schema.Record(Schema.String, Schema.String),
      )(request.parameters?.metadata);
      // Rebuild the remote result in a fresh HTTP double, not a second upgrade.
      transport.subscription.metadata = { ...metadata };
      transport.invoice.parent.subscription_details.metadata = {
        ...retained.invoice.parent.subscription_details.metadata,
      };
      transport.subscription.latest_invoice = request.observedResourceId!;
      transport.subscription.cancel_at_period_end = false;
      transport.subscription.cancel_at = null;
      assert.strictEqual(transport.subscription.latest_invoice, retained.invoice.id);
      transport.pay();
      transport.apply();
      const runtime = yield* startStripeBilling({
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
        returnUrlBase: "https://example.test",
        approvedReturnOrigins: ["https://example.test"],
      });
      yield* Stream.runHead(
        db
          .stream(
            app.synza_stripe_webhook_event.where({
              eventId: retained.input.eventId,
            }),
          )
          .pipe(
            Stream.filter(
              (rows) => rows[0]?.status === "processed" || rows[0]?.status === "blocked",
            ),
          ),
      );
      const accepted = yield* billingState(db);
      assert.strictEqual(
        accepted.webhookEvents[0]!.status,
        "processed",
        JSON.stringify(accepted.webhookEvents[0]),
      );
      const completed = accepted.stripeSubscriptions.find(
        (row) => row.id === retained.seed.operationId,
      )!;
      assert.strictEqual(completed.outcome, "accepted");
      assert.isNull(completed.pendingRequestId);
      assert.strictEqual(completed.upgradeRequestId, request.requestId);
      assert.strictEqual(completed.upgradeInvoiceId, retained.invoice.id);
      assert.strictEqual(completed.accountId, request.accountId);
      assert.strictEqual(completed.livemode, request.livemode);
      assert.isNotNull(completed.resultAssignmentId);
      const targets = accepted.subscriptions.filter(
        (row) =>
          row.sourceAssignmentId === retained.seed.sourceAssignmentId &&
          row.planVersionId === retained.seed.targetVersionId,
      );
      assert.lengthOf(targets, 1);
      const target = targets[0]!;
      assert.strictEqual(target.id, completed.resultAssignmentId);
      assert.strictEqual(target.phase, "assigned");
      assert.deepStrictEqual(target.effectiveAt, new Date(scheduledAt));
      assert.strictEqual(
        accepted.subscriptions.find((row) => row.id === retained.seed.sourceAssignmentId)!.phase,
        "ended",
      );
      assert.strictEqual(transport.subscription.billing_cycle_anchor, sourceStartsAt / 1000);
      // @lat: [[subscriptions#Immediate upgrade charges]]
      // Financial proration keeps the billing anchor; Allowances use target policy.
      const allowances = accepted.entitlements.filter((row) => row.subscriptionId === target.id);
      assert.lengthOf(allowances, 2);
      assert.lengthOf(accepted.entitlements, retained.original.entitlements.length + 2);
      const features = new Map(accepted.features.map((row) => [row.id, row.featureId]));
      for (const policy of ["fresh", "continued"]) {
        const prior = retained.original.entitlements.find(
          (row) => features.get(row.featureId) === policy,
        )!;
        const current = allowances.find((row) => features.get(row.featureId) === policy)!;
        assert.strictEqual(
          accepted.productFeatures.find((row) => row.id === current.productFeatureId)!.limit,
          20n,
        );
        if (policy === "continued") {
          assert.strictEqual(current.periodId, prior.periodId);
          assert.deepStrictEqual(current.anchorAt, prior.anchorAt);
          assert.strictEqual(current.baseConsumed, prior.baseConsumed);
        } else {
          assert.notStrictEqual(current.periodId, prior.periodId);
          assert.strictEqual(current.baseConsumed, 0n);
        }
      }
      assert.deepStrictEqual(accepted.reportReceipts, retained.original.reportReceipts);
      const invoices = accepted.stripeInvoices.filter(
        (row) => row.invoiceId === retained.invoice.id,
      );
      assert.lengthOf(invoices, 1);
      assert.strictEqual(invoices[0]!.amountPaid, 1355n);
      assert.deepStrictEqual(
        accepted.stripeInvoices.filter((row) => row.invoiceId !== retained.invoice.id),
        retained.before.stripeInvoices,
      );
      assert.lengthOf(accepted.webhookEvents, 1);
      const receipt = accepted.webhookEvents[0]!;
      assert.strictEqual(receipt.id, retained.before.webhookEvents[0]!.id);
      assertCompactedWebhookWork(receipt);
      assert.deepStrictEqual(receipt.receivedAt, retained.before.webhookEvents[0]!.receivedAt);
      assert.strictEqual(receipt.attemptCount, 1);
      const reads = transport.requests.length;
      assert.strictEqual(
        (yield* runtime.effects.handler(webhookRequest(retained.invoice, retained.input.eventId)))
          .status,
        200,
      );
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(transport.requests.length, reads);
      assert.isAbove(reads, 0);
      assert.isTrue(transport.requests.every((value) => value.method === "GET"));
      assert.isEmpty(transport.upgrades);
      assert.isEmpty(transport.mutations);
    }),
  );
});
