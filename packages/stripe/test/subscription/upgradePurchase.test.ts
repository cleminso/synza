import { assert, describe, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { billingTransaction } from "synza/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { claimWebhookEvent, webhookClaimLeaseMilliseconds } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";

import {
  billingState,
  openWebhookStore,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import { boundary, scheduledAt } from "../fixtures/scheduledFree.fixture.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

const optionsFor = (
  db: Effect.Success<ReturnType<typeof openWebhookStore>>,
  transport: ReturnType<typeof makeUpgradeTransport>,
) => ({
  db,
  tables: app,
  apiKey: "unused-local-key",
  approvedReturnOrigins: ["https://example.test"],
  stripeConfig: { httpClient: transport.httpClient },
});
const inputFor = (seed: Effect.Success<ReturnType<typeof seedUpgradePurchase>>) => ({
  customerId: seed.customerId,
  planId: "higher",
  requestKey: seed.requestKey,
  successUrl: "https://example.test/success",
  cancelUrl: "https://example.test/cancel",
});

function assertSourceRetained(
  before: Effect.Success<ReturnType<typeof billingState>>,
  after: Effect.Success<ReturnType<typeof billingState>>,
  seed: Effect.Success<ReturnType<typeof seedUpgradePurchase>>,
) {
  assert.deepStrictEqual(after.entitlements, before.entitlements);
  assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
  assert.isFalse(after.subscriptions.some((row) => row.planVersionId === seed.targetVersionId));
  assert.deepStrictEqual(
    after.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
    before.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
  );
  assert.strictEqual(
    after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
    "unresolved",
  );
}

// @lat: [[subscriptions#Immediate upgrade charges]]
// Native Jazz stores and SDK HTTP doubles. No live Stripe or signature checks.
describe("same-currency paid upgrade", () => {
  // @lat: [[stripeExecution#Completion and recovery]]
  it.effect.each([
    "kind",
    "requestId",
    "accountId",
    "livemode",
    "missing preparedSource",
    "missing target Price",
    "proration",
  ] as const)("rejects native upgrade corruption: %s", (corruption) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      assert.strictEqual(
        (yield* subscribe(options, inputFor(seed))).status,
        "interaction_required",
      );
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          if (corruption === "missing target Price") {
            const [mapping] = yield* tx.all(
              app.synza_stripe_product.where({ planVersionId: seed.targetVersionId }),
            );
            yield* tx.update(app.synza_stripe_product, mapping!.id, { stripePriceId: null });
          }
          if (corruption === "accountId" || corruption === "livemode") {
            const [association] = yield* tx.all(
              app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
            );
            yield* tx.update(
              app.synza_stripe_customer,
              association!.id,
              corruption === "accountId"
                ? { accountId: "acct_unrelated" }
                : { livemode: !operation.livemode },
            );
          }
          yield* updateStripePurchase(tx, seed.operationId, {
            ...(corruption === "missing preparedSource"
              ? {
                  preparedSourceInvoiceId: null,
                  preparedSourcePeriodStartsAt: null,
                  preparedSourcePeriodEndsAt: null,
                  preparedSourceBillingCycleAnchorAt: null,
                }
              : {}),
            ...(corruption === "kind" ? { pendingKind: null } : {}),
            ...(corruption === "requestId" ? { pendingRequestId: crypto.randomUUID() } : {}),
            ...(corruption === "proration"
              ? { pendingKind: "upgrade" as const, pendingProrationSecond: boundary / 1000 }
              : {}),
          });
        }),
      );
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      let notifications = 0;
      const error = yield* Effect.flip(
        subscribe(
          {
            ...options,
            on: {
              "customer.updated": () => {
                notifications++;
              },
            },
          },
          inputFor(seed),
        ),
      );
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(transport.mutations.length, mutations);
      assert.strictEqual(notifications, 0);
    }),
  );

  it.effect.each(["confirmed", "unconfirmed"] as const)(
    "requires %s card-only collection before sending the upgrade",
    (settings) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        transport.subscription.payment_settings.payment_method_types = ["card", "us_bank_account"];
        if (settings === "unconfirmed") {
          const makeRequest = transport.httpClient.makeRequest;
          transport.httpClient.makeRequest = async (...args) => {
            const response = await makeRequest(...args);
            const body = new URLSearchParams(typeof args[5] === "string" ? args[5] : "");
            return body.has("payment_settings[payment_method_types][0]")
              ? {
                  ...response,
                  toJSON: async () => ({
                    ...(await response.toJSON()),
                    payment_settings: { payment_method_types: ["card", "us_bank_account"] },
                  }),
                }
              : response;
          };
        }
        const before = yield* billingState(db);
        const result = yield* Effect.result(subscribe(optionsFor(db, transport), inputFor(seed)));
        const configurations = transport.mutations.filter((request) =>
          request.body.has("payment_settings[payment_method_types][0]"),
        );
        assert.lengthOf(configurations, 1);
        if (settings === "confirmed") {
          assert.strictEqual(result._tag, "Success");
          assert.deepStrictEqual(transport.subscription.payment_settings.payment_method_types, [
            "card",
          ]);
          assert.lengthOf(transport.upgrades, 1);
        } else {
          assert.strictEqual(result._tag, "Failure");
          assert.lengthOf(transport.upgrades, 0);
        }
        assertSourceRetained(before, yield* billingState(db), seed);
      }),
  );

  it.effect.each([
    "matching",
    "active sender",
    "changed sender",
    "wrong scope",
    "wrong customer",
    "wrong resource",
    "wrong price",
    "wrong boundary",
  ] as const)("recovers changed card metadata only with safe owned state: %s", (scenario) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      transport.subscription.payment_settings.payment_method_types = ["card", "us_bank_account"];
      const makeRequest = transport.httpClient.makeRequest;
      let loseResponse = true;
      transport.httpClient.makeRequest = async (...args) => {
        const response = await makeRequest(...args);
        const body = new URLSearchParams(typeof args[5] === "string" ? args[5] : "");
        if (loseResponse && body.has("payment_settings[payment_method_types][0]"))
          throw new Error("Lost card configuration response.");
        return response;
      };
      const options = optionsFor(db, transport);
      yield* Effect.flip(subscribe(options, inputFor(seed)));
      assert.lengthOf(transport.upgrades, 0);
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      const configuration = operation.action!;
      assert.isNotNull(configuration.senderRevision);
      assert.strictEqual(configuration.step, "configureCardCollection");
      transport.subscription.metadata.synza_request_id = "later-metadata";
      loseResponse = false;
      const before = yield* billingState(db);
      if (scenario === "active sender")
        yield* billingTransaction(db, (tx) =>
          updateStripePurchase(tx, seed.operationId, {
            pendingSenderRevision: null,
          }),
        );
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      const recoveringRequest = transport.httpClient.makeRequest;
      transport.httpClient.makeRequest = async (...args) => {
        const response = await recoveringRequest(...args);
        if (
          args[3] !== "GET" ||
          new URL(args[2], "https://stripe.invalid").pathname !==
            `/v1/subscriptions/${seed.subscriptionId}`
        )
          return response;
        if (scenario === "changed sender")
          await run(
            billingTransaction(db, (tx) =>
              updateStripePurchase(tx, seed.operationId, {
                pendingSenderRevision: crypto.randomUUID(),
              }),
            ),
          );
        return {
          ...response,
          toJSON: async () => {
            const value = await response.toJSON();
            if (scenario === "wrong scope") value.livemode = true;
            if (scenario === "wrong customer") value.customer = "cus_unrelated";
            if (scenario === "wrong resource") value.id = "sub_unrelated";
            if (scenario === "wrong price") value.items.data[0].price.id = "price_unrelated";
            if (scenario === "wrong boundary") value.items.data[0].current_period_end++;
            return value;
          },
        };
      };
      const mutations = transport.mutations.length;
      if (scenario !== "matching") {
        yield* Effect.flip(subscribe(options, inputFor(seed)));
        assert.lengthOf(transport.upgrades, 0);
        assert.strictEqual(transport.mutations.length, mutations);
        const after = yield* billingState(db);
        assertSourceRetained(before, after, seed);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.pendingRequestId,
          configuration.requestId,
        );
        return;
      }
      assert.strictEqual(
        (yield* subscribe(options, inputFor(seed))).status,
        "interaction_required",
      );
      assert.lengthOf(transport.upgrades, 1);
      assert.strictEqual(transport.mutations.length, mutations + 1);
      transport.pay();
      transport.apply();
      assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  it.effect(
    "continues the captured upgrade without replacing source access before acceptance",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const before = yield* billingState(db);
        const result = yield* subscribe(optionsFor(db, transport), inputFor(seed));
        assert.strictEqual(result.status, "interaction_required");
        assert.isNull(result.paymentUrl);
        assert.strictEqual(result.invoice?.providerInvoiceId, "in_upgrade");
        assert.strictEqual(result.invoice?.hostedUrl, transport.invoice.hosted_invoice_url);
        assert.lengthOf(transport.upgrades, 1);
        const wire = transport.upgrades[0]!.body;
        const key = transport.upgrades[0]!.idempotencyKey;
        assert(typeof key === "string");
        assert.deepStrictEqual(Object.fromEntries(wire), {
          payment_behavior: "pending_if_incomplete",
          proration_behavior: "always_invoice",
          "billing_cycle_anchor[type]": "unchanged",
          proration_date: String(scheduledAt / 1000),
          "items[0][id]": seed.subscriptionItemId,
          "items[0][price]": "price_higher",
          "items[0][quantity]": "1",
          "metadata[synza_operation_id]": seed.operationId,
          "metadata[synza_plan_version_id]": seed.targetVersionId,
          "metadata[synza_request_id]": key,
          "metadata[synza_transition_step]": "upgrade",
        });
        assert.strictEqual(transport.subscription.billing_cycle_anchor, sourceStartsAt / 1000);
        const after = yield* billingState(db);
        assertSourceRetained(before, after, seed);
        // @lat: [[subscriptions#Conflicting and future changes]]
        // Clearing cancellation does not depend on upgrade settlement.
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.phase,
          "ended",
        );
        assert.isFalse(transport.subscription.cancel_at_period_end);
        const retry = yield* subscribe(optionsFor(db, transport), inputFor(seed));
        assert.deepStrictEqual(retry, result);
        assert.lengthOf(transport.upgrades, 1);
        assert.deepStrictEqual((yield* billingState(db)).reportReceipts, before.reportReceipts);
      }),
  );

  // @lat: [[provider#Verification and uncertain outcomes]]
  it.effect.each([
    { name: "missing items", items: undefined },
    { name: "null items", items: null },
    { name: "missing data", items: { has_more: false } },
    { name: "null data", items: { data: null, has_more: false } },
    { name: "null item", items: { data: [null], has_more: false } },
    { name: "missing price", items: { data: [{ id: "si_invalid" }], has_more: false } },
  ] as const)("returns typed uncertainty for $name during upgrade recovery", ({ items }) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      const makeRequest = transport.httpClient.makeRequest;
      transport.httpClient.makeRequest = async (...args) => {
        const response = await makeRequest(...args);
        return args[3] === "GET" &&
          new URL(args[2], "https://stripe.invalid").pathname ===
            `/v1/subscriptions/${seed.subscriptionId}`
          ? { ...response, toJSON: async () => ({ ...(await response.toJSON()), items }) }
          : response;
      };
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      const error = yield* Effect.flip(subscribe(options, inputFor(seed)));
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assertSourceRetained(before, yield* billingState(db), seed);
      assert.strictEqual(transport.mutations.length, mutations);
    }),
  );

  for (const first of ["payment", "terms"] as const) {
    it.effect(`accepts only after both settlement and applied terms, with ${first} first`, () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        const before = yield* billingState(db);
        yield* subscribe(options, inputFor(seed));
        if (first === "payment") transport.pay();
        else transport.apply();
        const incomplete = yield* subscribe(options, inputFor(seed));
        assert.notStrictEqual(incomplete.status, "accepted");
        assertSourceRetained(before, yield* billingState(db), seed);
        if (first === "payment") transport.apply();
        else transport.pay();
        const accepted = yield* subscribe(options, inputFor(seed));
        assert.strictEqual(accepted.status, "accepted");
        const after = yield* billingState(db);
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(operation.outcome, "accepted");
        assert.isNotNull(operation.resultAssignmentId);
        assert.strictEqual(operation.subscriptionId, seed.subscriptionId);
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
          "ended",
        );
        const target = after.subscriptions.find((row) => row.id === operation.resultAssignmentId)!;
        assert.strictEqual(target.planVersionId, seed.targetVersionId);
        assert.strictEqual(target.sourceAssignmentId, seed.sourceAssignmentId);
        assert.strictEqual(transport.subscription.billing_cycle_anchor, sourceStartsAt / 1000);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        const features = new Map(after.features.map((row) => [row.id, row.featureId]));
        for (const policy of ["fresh", "continued"]) {
          const prior = before.entitlements.find((row) => features.get(row.featureId) === policy)!;
          const current = after.entitlements.find(
            (row) => row.subscriptionId === target.id && features.get(row.featureId) === policy,
          )!;
          assert.isDefined(current);
          assert.strictEqual(
            after.productFeatures.find((row) => row.id === current.productFeatureId)!.limit,
            20n,
          );
          if (policy === "continued") {
            assert.strictEqual(current.periodId, prior.periodId);
            assert.deepStrictEqual(current.anchorAt, prior.anchorAt);
            assert.strictEqual(current.baseConsumed, prior.baseConsumed);
          } else {
            assert.notStrictEqual(current.id, prior.id);
            assert.notStrictEqual(current.periodId, prior.periodId);
            assert.strictEqual(current.baseConsumed, 0n);
          }
          const retained = after.entitlements.find((row) => row.id === prior.id)!;
          assert.strictEqual(retained.periodId, prior.periodId);
          assert.strictEqual(retained.baseConsumed, prior.baseConsumed);
          assert.deepStrictEqual(retained.anchorAt, prior.anchorAt);
          assert.isTrue(current.periodGranted);
        }
        const sends = transport.requests.length;
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        assert.strictEqual(transport.requests.length, sends);
        assert.deepStrictEqual(yield* billingState(db), after);
        assert.lengthOf(transport.upgrades, 1);
      }),
    );
  }

  // @lat: [[stripe#Subscription operations]]
  it.effect("keeps the original unpaid invoice when latest_invoice changes to a paid invoice", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      const before = yield* billingState(db);
      const later = {
        ...structuredClone(transport.invoice),
        id: "in_later",
        status: "paid",
        amount_remaining: 0,
        amount_paid: transport.invoice.total,
      };
      transport.additionalInvoices.push(later);
      transport.subscription.latest_invoice = later.id;
      const pending = yield* subscribe(options, inputFor(seed));
      assert.strictEqual(pending.status, "interaction_required");
      assert.strictEqual(pending.invoice?.providerInvoiceId, transport.invoice.id);
      assertSourceRetained(before, yield* billingState(db), seed);
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      assert.strictEqual(operation.action!.observedResourceId, transport.invoice.id);
      transport.pay();
      transport.apply();
      assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
      const accepted = yield* billingState(db);
      assert.isFalse(accepted.stripeInvoices.some((row) => row.invoiceId === later.id));
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  it.effect("blocks every cleanup and upgrade mutation when the source invoice is unpaid", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      transport.source.invoice.status = "open";
      transport.source.invoice.amount_paid = 0;
      transport.source.invoice.amount_remaining = 2000;
      transport.subscription.schedule = transport.schedule.id;
      const before = yield* billingState(db);
      yield* Effect.flip(subscribe(optionsFor(db, transport), inputFor(seed)));
      assert.lengthOf(transport.mutations, 0);
      const after = yield* billingState(db);
      assertSourceRetained(before, after, seed);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
      const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.strictEqual(operation.preparedSourceInvoiceId, "in_source");
      assert.isNull(operation.pendingRequestId);
    }),
  );

  it.effect("keeps confirmed cleanup when upgrade payment fails and rejects another Plan", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      const before = yield* billingState(db);
      yield* subscribe(options, inputFor(seed));
      transport.payment.status = "open";
      const result = yield* subscribe(options, inputFor(seed));
      assert.notStrictEqual(result.status, "accepted");
      assert.isFalse(transport.subscription.cancel_at_period_end);
      const after = yield* billingState(db);
      assertSourceRetained(before, after, seed);
      assert.strictEqual(
        after.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.phase,
        "ended",
      );
      const writes = transport.mutations.length;
      yield* Effect.flip(
        subscribe(options, {
          ...inputFor(seed),
          planId: "free",
          requestKey: crypto.randomUUID(),
        }),
      );
      assert.strictEqual(transport.mutations.length, writes);
      assert.deepStrictEqual(yield* billingState(db), after);
    }),
  );

  it.effect(
    "recovers a lost response only when the invoice carries original target-request metadata",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        // Explicit positive correlation variant; the default freezes source metadata.
        transport.invoiceMetadataMode = "target";
        const options = optionsFor(db, transport);
        transport.afterUpgrade = async () => {
          throw new Error("Lost upgrade response.");
        };
        yield* Effect.flip(subscribe(options, inputFor(seed)));
        const attempts = transport.upgrades.length;
        assert.isAbove(attempts, 0);
        const original = transport.upgrades[0]!;
        assert.isDefined(original.idempotencyKey);
        for (const attempt of transport.upgrades) {
          assert.strictEqual(attempt.idempotencyKey, original.idempotencyKey);
          assert.strictEqual(attempt.body.toString(), original.body.toString());
          assert.strictEqual(attempt.path, original.path);
        }
        transport.afterUpgrade = undefined;
        const result = yield* subscribe(options, inputFor(seed));
        assert.notStrictEqual(result.status, "accepted");
        assert.lengthOf(transport.upgrades, attempts);
        const operations = yield* db.all(
          app.synza_purchases.where({
            customerId: seed.customerRowId,
            requestKey: seed.requestKey,
          }),
        );
        assert.lengthOf(operations, 1);
        assert.strictEqual(operations[0]!.id, seed.operationId);
        transport.pay();
        transport.apply();
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        assert.lengthOf(transport.upgrades, attempts);
      }),
  );

  it.effect("blocks the upgrade when prerequisite cancellation cleanup is not confirmed", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      transport.beforeMutation = async (_path, body) => {
        if (body.get("cancel_at_period_end") === "false") throw new Error("Cleanup unavailable.");
      };
      const before = yield* billingState(db);
      yield* Effect.flip(subscribe(optionsFor(db, transport), inputFor(seed)));
      assert.lengthOf(transport.upgrades, 0);
      assertSourceRetained(before, yield* billingState(db), seed);
      assert.isTrue(transport.subscription.cancel_at_period_end);
      assert.isAbove(transport.mutations.length, 0);
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      const request = operation.action;
      assert.isNotNull(request?.senderRevision);
      assert.strictEqual(request?.step, "clearCancellation");
      assert.strictEqual(request?.requestId, transport.mutations.at(-1)!.idempotencyKey);
    }),
  );

  // @lat: [[stripeExecution#Completion and recovery]]
  it.effect("retains sender completion before interruption stops dependent upgrade work", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const entered = yield* Deferred.make<void>();
      const response = yield* Deferred.make<void>();
      const runPromise = Effect.runPromiseWith(yield* Effect.context());
      transport.beforeMutation = async (_path, body) => {
        if (body.get("cancel_at_period_end") !== "false") return;
        await runPromise(
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(response))),
        );
      };
      const before = yield* billingState(db);
      const exit = yield* Effect.gen(function* () {
        const sender = yield* subscribe(optionsFor(db, transport), inputFor(seed)).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        const inFlight = (yield* billingState(db)).stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        const unfinished = inFlight.action;
        assert.isDefined(unfinished);
        assert.isNull(unfinished!.senderRevision);
        assert.strictEqual(unfinished!.requestId, transport.mutations.at(-1)!.idempotencyKey);
        const interrupted = yield* Fiber.interrupt(sender).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(response, undefined);
        yield* Fiber.join(interrupted);
        return yield* Fiber.await(sender);
      }).pipe(Effect.ensuring(Deferred.succeed(response, undefined)));
      assert(Exit.isFailure(exit));
      assert(Cause.hasInterruptsOnly(exit.cause));
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      const request = operation.action;
      assert.isNotNull(request?.senderRevision);
      assert.strictEqual(request?.step, "clearCancellation");
      assert.strictEqual(request?.requestId, transport.mutations.at(-1)!.idempotencyKey);
      assert.lengthOf(transport.upgrades, 0);
      assertSourceRetained(before, yield* billingState(db), seed);
    }),
  );

  it.effect("does not infer terminal closure from an elapsed pending-update deadline", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      // Keep the current paid source period open while the pending update expires.
      transport.subscription.pending_update!.expires_at = scheduledAt / 1000 + 1;
      yield* TestClock.setTime(scheduledAt + 2000);
      const result = yield* Effect.result(subscribe(options, inputFor(seed)));
      if (result._tag === "Success") assert.notStrictEqual(result.success.status, "accepted");
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      assert.strictEqual(operation.outcome, "unresolved");
      assert.lengthOf(transport.upgrades, 1);
      assert.isBelow(scheduledAt + 2000, boundary);
    }),
  );

  it.effect("rejects customer removal before any provider request", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_customers, seed.customerRowId, {
          removalId: crypto.randomUUID(),
        }),
      );
      const transport = makeUpgradeTransport(seed);
      const before = yield* billingState(db);
      yield* Effect.flip(subscribe(optionsFor(db, transport), inputFor(seed)));
      assert.lengthOf(transport.requests, 0);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("accepts webhook settlement once and replays the claim without provider work", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      transport.pay();
      transport.apply();
      const input = upgradeInput(seed, transport);
      const receipt = yield* receiveWebhookEvent(options, input);
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      assert.isNotNull(claim);
      const before = yield* billingState(db);
      assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), { changed: true });
      const after = yield* billingState(db);
      assert.strictEqual(
        after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
        "accepted",
      );
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      assert.strictEqual(
        after.webhookEvents.find((row) => row.eventId === input.eventId)!.status,
        "processed",
      );
      const requests = transport.requests.length;
      assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), { changed: false });
      assert.strictEqual(transport.requests.length, requests);
      assert.strictEqual(
        (yield* subscribe(options, {
          ...inputFor(seed),
          successUrl: "https://example.test/another-success",
          cancelUrl: "https://example.test/another-cancel",
        })).status,
        "accepted",
      );
      assert.strictEqual(transport.requests.length, requests);
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  it.effect(
    "rolls back settled replacement, allowances, invoice and outcome when receipt completion fails",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.pay();
        transport.apply();
        const receipt = yield* receiveWebhookEvent(options, upgradeInput(seed, transport));
        const claim = (yield* claimWebhookEvent(options, receipt))!;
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
                  if (id === receipt.eventRowId) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: "Lost settled receipt completion.",
                    });
                  }
                }),
              }),
            ),
        };
        yield* Effect.flip(consumeUpgradeNotification({ ...options, db: failing }, claim));
        assert.isTrue(injected);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: true,
        });
        const after = yield* billingState(db);
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(operation.outcome, "accepted");
        assert.isNotNull(operation.resultAssignmentId);
        assert.lengthOf(
          after.subscriptions.filter((row) => row.planVersionId === seed.targetVersionId),
          1,
        );
        assert.lengthOf(
          after.entitlements.filter((row) => row.subscriptionId === operation.resultAssignmentId),
          2,
        );
        assert.lengthOf(
          after.stripeInvoices.filter((row) => row.invoiceId === "in_upgrade"),
          1,
        );
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processed",
        );
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: false,
        });
        assert.deepStrictEqual(yield* billingState(db), after);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect(
    "uses the original invoice when invoice.paid carries a different continuation request",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.pay();
        transport.apply();
        const input = { ...upgradeInput(seed, transport), requestKey: crypto.randomUUID() };
        const receipt = yield* receiveWebhookEvent(options, input);
        const claim = (yield* claimWebhookEvent(options, receipt))!;
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: true,
        });
        assert.lengthOf(transport.upgrades, 1);
        assert.strictEqual(
          (yield* db.all(app.synza_purchases.where({ id: seed.operationId })))[0]!.outcome,
          "accepted",
        );
      }),
  );

  // @lat: [[stripe#Payment coverage evidence]]
  it.effect.each(["snapshot", "current"] as const)(
    "uses verified current upgrade items rather than %s invoice lines",
    (mismatch) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.pay();
        transport.apply();
        const snapshot = structuredClone(transport.invoice);
        const lines = structuredClone(transport.lines);
        if (mismatch === "snapshot")
          lines[0]!.parent.subscription_item_details.subscription_item = "si_unrelated";
        else transport.subscription.items.data[0]!.id = "si_unrelated";
        const signingSecret = "whsec_upgrade_stale_lines";
        const payload = JSON.stringify({
          id: "evt_upgrade_stale_lines",
          object: "event",
          type: "invoice.paid",
          api_version: stripeApiVersion,
          livemode: false,
          request: { idempotency_key: "payment-continuation" },
          data: {
            object: {
              ...snapshot,
              object: "invoice",
              lines: { object: "list", data: lines, has_more: false },
            },
          },
        });
        const ingress = makeStripeWebhookIngress({
          ...options,
          signingSecret,
          destination: { accountId: "acct_local", livemode: false },
        });
        assert.strictEqual(
          (yield* ingress(
            new Request("https://example.test/webhook", {
              method: "POST",
              body: payload,
              headers: {
                "stripe-signature": Stripe.webhooks.generateTestHeaderString({
                  payload,
                  secret: signingSecret,
                }),
              },
            }),
          )).status,
          200,
        );
        const event = (yield* db.all(app.synza_stripe_webhook_event))[0]!;
        assert.strictEqual(event.workKind, "upgrade");
        const receipt = { eventRowId: event.id };
        const claim = (yield* claimWebhookEvent(options, receipt))!;
        const before = yield* billingState(db);
        const mutations = transport.mutations.length;
        let notifications = 0;
        const observed = {
          ...options,
          on: {
            "customer.updated": () => {
              notifications++;
            },
          },
        };
        if (mismatch === "current") {
          const error = yield* Effect.flip(consumeUpgradeNotification(observed, claim));
          assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
          assert.deepStrictEqual(yield* billingState(db), before);
          assert.strictEqual(notifications, 0);
        } else {
          assert.deepStrictEqual(yield* consumeUpgradeNotification(observed, claim), {
            changed: true,
          });
          const after = yield* billingState(db);
          const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
          assert.strictEqual(operation.outcome, "accepted");
          assert.strictEqual(
            after.subscriptions.find((row) => row.id === operation.resultAssignmentId)!
              .planVersionId,
            seed.targetVersionId,
          );
          assert.strictEqual(
            after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
            "ended",
          );
          assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
          assert.strictEqual(notifications, 1);
          const requests = transport.requests.length;
          assert.deepStrictEqual(yield* consumeUpgradeNotification(observed, claim), {
            changed: false,
          });
          assert.strictEqual(transport.requests.length, requests);
          assert.strictEqual(notifications, 1);
        }
        assert.strictEqual(transport.mutations.length, mutations);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect("rejects a replaced upgrade webhook claim before any provider read", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      const receipt = yield* receiveWebhookEvent(options, upgradeInput(seed, transport));
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      yield* TestClock.setTime(scheduledAt + webhookClaimLeaseMilliseconds);
      const replacement = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(replacement);
      assert.notStrictEqual(replacement!.claimId, claim.claimId);
      const before = yield* billingState(db);
      const requests = transport.requests.length;
      yield* Effect.flip(consumeUpgradeNotification(options, claim));
      assert.strictEqual(transport.requests.length, requests);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("does not accept payment after customer removal starts during webhook reads", () =>
    Effect.gen(function* () {
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      transport.pay();
      transport.apply();
      const receipt = yield* receiveWebhookEvent(options, upgradeInput(seed, transport));
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      transport.beforeInvoiceRead = async () => {
        transport.beforeInvoiceRead = undefined;
        await runPromise(
          billingTransaction(db, (tx) =>
            tx.update(app.synza_customers, seed.customerRowId, { removalId: crypto.randomUUID() }),
          ),
        );
      };
      const before = yield* billingState(db);
      yield* Effect.flip(consumeUpgradeNotification(options, claim));
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      assert.strictEqual(
        after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
        "unresolved",
      );
      assert.notStrictEqual(
        after.webhookEvents.find((row) => row.id === receipt.eventRowId)?.status,
        "processed",
      );
    }),
  );

  it.effect.each(["outcome", "receipt"] as const)(
    "accepts exact unpaid void and webhook completion atomically across a failed %s write",
    (failedWrite) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.invoice.status = "void";
        transport.invoice.status_transitions.voided_at = scheduledAt / 1000 + 1;
        transport.payment.status = "canceled";
        transport.subscription.pending_update = null;
        yield* TestClock.setTime(scheduledAt + 2000);
        const input = upgradeInput(seed, transport);
        const expired = {
          ...input,
          type: "customer.subscription.pending_update_expired" as const,
        };
        const receipt = yield* receiveWebhookEvent(options, expired);
        const claim = (yield* claimWebhookEvent(options, receipt))!;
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
                  if (id === (failedWrite === "outcome" ? seed.operationId : receipt.eventRowId)) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: "Lost terminal acceptance.",
                    });
                  }
                }),
              }),
            ),
        };
        yield* Effect.flip(consumeUpgradeNotification({ ...options, db: failing }, claim));
        assert.isTrue(injected);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: false,
        });
        const after = yield* billingState(db);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "closedWithoutActivation",
        );
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processed",
        );
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        const requests = transport.requests.length;
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: false,
        });
        assert.strictEqual(transport.requests.length, requests);
        const closed = yield* Effect.flip(subscribe(options, inputFor(seed)));
        assert.strictEqual(closed.code, "CONFLICT");
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect.each([
    "openAllocation",
    "pendingUpdate",
    "differentSource",
    "quantity",
    "invalidPeriod",
    "unfinishedSender",
  ] as const)("does not close a void invoice with %s evidence still unresolved", (remaining) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      transport.invoice.status = "void";
      transport.invoice.status_transitions.voided_at = scheduledAt / 1000;
      transport.payment.status = remaining === "openAllocation" ? "open" : "canceled";
      if (remaining !== "pendingUpdate") transport.subscription.pending_update = null;
      if (remaining === "differentSource") transport.apply();
      if (remaining === "quantity") transport.subscription.items.data[0]!.quantity = 2;
      if (remaining === "invalidPeriod")
        transport.subscription.items.data[0]!.current_period_start =
          transport.subscription.items.data[0]!.current_period_end;
      if (remaining === "unfinishedSender") {
        yield* db.serializableTransaction((tx) =>
          updateStripePurchase(tx, seed.operationId, {
            pendingSenderRevision: null,
          }),
        );
        yield* TestClock.setTime(scheduledAt + 25 * 60 * 60 * 1000);
      }
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      const result = yield* Effect.result(subscribe(options, inputFor(seed)));
      if (result._tag === "Success") assert.notStrictEqual(result.success.status, "accepted");
      const operation = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      assert.strictEqual(operation.outcome, "unresolved");
      assertSourceRetained(before, yield* billingState(db), seed);
      assert.strictEqual(transport.mutations.length, mutations);
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  // @lat: [[stripe#Subscription operations]]
  it.effect.each(["paid", "canceled", "open"] as const)(
    "closes a renewed source with historical money only without a live allocation: %s",
    (allocationStatus) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.invoice.status = "void";
        transport.invoice.status_transitions.voided_at = scheduledAt / 1000;
        transport.invoice.amount_paid = 100;
        transport.invoice.post_payment_credit_notes_amount = 100;
        transport.payment.status = allocationStatus;
        transport.payment.amount_paid = 100;
        transport.subscription.pending_update = null;
        const item = transport.subscription.items.data[0]!;
        item.current_period_start = item.current_period_end;
        item.current_period_end += 28 * 24 * 60 * 60;
        const before = yield* billingState(db);
        const receipt = yield* receiveWebhookEvent(options, upgradeInput(seed, transport));
        const claim = (yield* claimWebhookEvent(options, receipt))!;
        const result = yield* Effect.result(consumeUpgradeNotification(options, claim));
        const after = yield* billingState(db);
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        if (allocationStatus === "open") {
          assert.strictEqual(result._tag, "Failure");
          assert.strictEqual(operation.outcome, "unresolved");
        } else {
          assert.strictEqual(result._tag, "Success");
          assert.strictEqual(operation.outcome, "closedWithoutActivation");
          assert.strictEqual(operation.terminalReason, "UPGRADE_CLOSED_WITHOUT_ACTIVATION");
        }
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect("does not close a void invoice with duplicate allocation IDs across pages", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      transport.invoice.status = "void";
      transport.invoice.status_transitions.voided_at = scheduledAt / 1000;
      transport.payment.status = "canceled";
      transport.subscription.pending_update = null;
      const allocation = { ...transport.payment };
      const allocationCursors: Array<string | null> = [];
      const httpClient: typeof transport.httpClient = {
        ...transport.httpClient,
        makeRequest: async (...args) => {
          const response = await transport.httpClient.makeRequest(...args);
          const url = new URL(args[2], "https://stripe.invalid");
          if (
            url.pathname !== "/v1/invoice_payments" ||
            url.searchParams.get("invoice") !== transport.invoice.id
          )
            return response;
          const cursor = url.searchParams.get("starting_after");
          allocationCursors.push(cursor);
          const page = {
            object: "list",
            url: url.pathname,
            data: [allocation],
            has_more: cursor === null,
          };
          return {
            ...response,
            getRawResponse: () => page,
            toJSON: async () => page,
          };
        },
      };
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      const result = yield* Effect.result(
        subscribe({ ...options, stripeConfig: { httpClient } }, inputFor(seed)),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
      const after = yield* billingState(db);
      assertSourceRetained(before, after, seed);
      assert.strictEqual(transport.mutations.length, mutations);
      assert.lengthOf(transport.upgrades, 1);
      assert.deepStrictEqual(allocationCursors, [null, allocation.id]);
    }),
  );

  it.effect(
    "retains verified target cancellation and schedule facts without repeating cleanup",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        const mutations = transport.mutations.length;
        transport.pay();
        transport.apply();
        // Future intent changed after the original update; acceptance records
        // verified provider facts instead of assuming cleanup still describes them.
        transport.subscription.cancel_at_period_end = true;
        transport.subscription.cancel_at = boundary / 1000;
        transport.subscription.schedule = transport.schedule.id;
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        const operation = (yield* billingState(db)).stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        assert.isTrue(operation.cancelAtPeriodEnd);
        assert.strictEqual(operation.subscriptionScheduleId, transport.schedule.id);
        assert.strictEqual(operation.subscriptionId, seed.subscriptionId);
        assert.strictEqual(transport.mutations.length, mutations);
        assert.isTrue(transport.subscription.cancel_at_period_end);
        assert.strictEqual(transport.subscription.schedule, transport.schedule.id);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect("recovers a failed invoice checkpoint from explicit target-request metadata", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      transport.invoiceMetadataMode = "target";
      let injected = false;
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                yield* tx.update(table, id, data, writeOptions);
                const operation = (yield* tx.all(
                  app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
                ))[0];
                if (id === operation?.id && !injected) {
                  if (operation.upgradeInvoiceId === "in_upgrade") {
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: "Lost original invoice checkpoint.",
                    });
                  }
                }
              }),
            }),
          ),
      };
      yield* Effect.flip(subscribe(optionsFor(failing, transport), inputFor(seed)));
      assert.isTrue(injected);
      assert.lengthOf(transport.upgrades, 1);
      const interrupted = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      const request = interrupted.action!;
      assert.isNotNull(request.senderRevision);
      assert.isUndefined(request.observedResourceId);
      transport.pay();
      transport.apply();
      assert.strictEqual(
        (yield* subscribe(optionsFor(db, transport), inputFor(seed))).status,
        "accepted",
      );
      const accepted = (yield* billingState(db)).stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!;
      assert.isNull(accepted.pendingRequestId);
      assert.strictEqual(accepted.upgradeInvoiceId, "in_upgrade");
      assert.strictEqual(accepted.upgradeRequestId, request.requestId);
      assert.strictEqual(transport.upgrades[0]!.idempotencyKey, request.requestId);
      assert.strictEqual(accepted.accountId, request.accountId);
      assert.strictEqual(accepted.livemode, request.livemode);
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  it.effect("uses the first upgrade invoice as paid source proof for the next upgrade", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      const options = optionsFor(db, transport);
      transport.acceptImmediately = true;
      assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
      const first = yield* billingState(db);
      const firstOperation = first.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      transport.prepareNext();
      transport.acceptImmediately = false;
      const nextInput = { ...inputFor(seed), planId: "highest", requestKey: crypto.randomUUID() };
      assert.strictEqual((yield* subscribe(options, nextInput)).status, "interaction_required");
      const pending = yield* billingState(db);
      assert.deepStrictEqual(pending.entitlements, first.entitlements);
      assert.deepStrictEqual(pending.reportReceipts, first.reportReceipts);
      assert.strictEqual(
        pending.subscriptions.find((row) => row.id === firstOperation.resultAssignmentId)!.phase,
        "assigned",
      );
      transport.pay();
      transport.apply();
      assert.strictEqual((yield* subscribe(options, nextInput)).status, "accepted");
      const after = yield* billingState(db);
      const second = after.stripeSubscriptions.find(
        (row) => row.requestKey === nextInput.requestKey,
      )!;
      assert.strictEqual(second.planVersionId, seed.highestVersionId);
      assert.strictEqual(second.sourceAssignmentId, firstOperation.resultAssignmentId);
      assert.strictEqual(second.subscriptionId, seed.subscriptionId);
      assert.strictEqual(second.preparedSourceInvoiceId, "in_upgrade");
      assert.strictEqual(
        second.sourceAssignmentId,
        first.stripeSubscriptions.find((row) => row.id === seed.operationId)!.resultAssignmentId,
      );
      assert.strictEqual(transport.subscription.billing_cycle_anchor, sourceStartsAt / 1000);
      assert.deepStrictEqual(after.reportReceipts, first.reportReceipts);
      assert.lengthOf(transport.upgrades, 2);
      const requests = transport.requests.length;
      assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
      assert.strictEqual(transport.requests.length, requests);
      assert.deepStrictEqual(yield* billingState(db), after);
    }),
  );

  it.effect(
    "requires original signed request proof when the invoice checkpoint and target metadata are absent",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const options = optionsFor(db, transport);
        let injected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                  yield* tx.update(table, id, data, writeOptions);
                  const operation = (yield* tx.all(
                    app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
                  ))[0];
                  if (id === operation?.id && !injected) {
                    if (operation.upgradeInvoiceId === "in_upgrade") {
                      injected = true;
                      return yield* new JazzError({
                        operation: "update",
                        cause: "Lost causal invoice checkpoint.",
                      });
                    }
                  }
                }),
              }),
            ),
        };
        yield* Effect.flip(subscribe({ ...options, db: failing }, inputFor(seed)));
        assert.isTrue(injected);
        const interrupted = (yield* billingState(db)).stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        const request = interrupted.action!;
        assert.isUndefined(request.observedResourceId);
        assert.isNotNull(request.senderRevision);
        // Stripe may freeze the source metadata on the invoice before updating
        // the Subscription. Economic line matching does not prove request identity.
        assert.notStrictEqual(
          transport.invoice.parent.subscription_details.metadata.synza_request_id,
          request.requestId,
        );
        transport.pay();
        transport.apply();
        const before = yield* billingState(db);
        const unknown = yield* Effect.flip(subscribe(options, inputFor(seed)));
        assert.strictEqual(unknown.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.lengthOf(transport.upgrades, 1);

        const observation = upgradeInput(seed, transport);
        const laterPayment = { ...observation, requestKey: crypto.randomUUID() };
        const lateReceipt = yield* receiveWebhookEvent(options, laterPayment);
        const lateClaim = (yield* claimWebhookEvent(options, lateReceipt))!;
        const blocked = yield* Effect.flip(consumeUpgradeNotification(options, lateClaim));
        assert.strictEqual(blocked.code, "OUTCOME_UNKNOWN");
        const pending = yield* billingState(db);
        assert.deepStrictEqual(pending.subscriptions, before.subscriptions);
        assert.deepStrictEqual(pending.entitlements, before.entitlements);
        assert.deepStrictEqual(pending.reportReceipts, before.reportReceipts);
        assert.notStrictEqual(
          pending.webhookEvents.find((row) => row.id === lateReceipt.eventRowId)!.status,
          "processed",
        );
        assert.strictEqual(
          pending.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "unresolved",
        );

        const originalObservation = {
          ...observation,
          requestKey: request.requestId,
          eventId: crypto.randomUUID(),
        };
        const receipt = yield* receiveWebhookEvent(options, originalObservation);
        const claim = (yield* claimWebhookEvent(options, receipt))!;
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: true,
        });
        const accepted = yield* billingState(db);
        assert.strictEqual(
          accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "accepted",
        );
        assert.deepStrictEqual(accepted.reportReceipts, before.reportReceipts);
        assert.lengthOf(transport.upgrades, 1);
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, lateClaim), {
          changed: false,
        });
        assert.deepStrictEqual((yield* billingState(db)).entitlements, accepted.entitlements);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect(
    "retains sender completion without activation when removal starts during the upgrade",
    () =>
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        transport.acceptImmediately = true;
        transport.afterUpgrade = () =>
          runPromise(
            billingTransaction(db, (tx) =>
              tx.update(app.synza_customers, seed.customerRowId, {
                removalId: crypto.randomUUID(),
              }),
            ),
          );
        const before = yield* billingState(db);
        yield* Effect.flip(subscribe(optionsFor(db, transport), inputFor(seed)));
        const after = yield* billingState(db);
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        const request = operation.action!;
        assert.isNotNull(request.senderRevision);
        assert.strictEqual(operation.outcome, "unresolved");
        assert.isNull(operation.resultAssignmentId);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.deepStrictEqual(
          after.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
          before.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
        );
        assert.lengthOf(transport.upgrades, 1);
      }),
  );
});
