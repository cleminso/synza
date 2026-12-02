import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz, JazzError, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { SynzaError } from "synza";
import { plan } from "synza";
import { activateFreeAssignment } from "synza/effect";
import { acceptReadyVersions, retainCatalogVersions } from "synza/effect";

import { consumeCheckoutCompleted } from "#checkout/consumeCompletedNotification.ts";
import { verifyCheckoutActivation } from "#checkout/evidence.provider.ts";
import { continueCheckoutPurchase } from "#checkout/purchase.service.ts";
import { readCustomerAction } from "#customer/customer.storage.ts";
import { removeStripeCustomer } from "#customer/removeStripeCustomer.command.ts";
import { clearPurchaseAction } from "#subscription/purchase.storage.ts";
import { WebhookAcceptanceUnknown } from "#webhook/acceptance.ts";
import { claimWebhookEvent, webhookClaimLeaseMilliseconds } from "#webhook/attempts.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  insertPurchase,
  openWebhookStore,
  startStripeBilling,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import {
  makeCheckoutCompletedTransport,
  seedCheckoutCompleted,
} from "../fixtures/checkoutCompleted.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import { renewalEndsAt } from "../fixtures/invoicePaid.fixture.ts";
import { boundary } from "../fixtures/scheduledFree.fixture.ts";

const admit = Effect.fnUntraced(function* (
  db: JazzDb,
  input: Extract<WebhookProcessingInput, { kind: "checkoutCompleted" }>,
) {
  const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
  const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
  assert.isNotNull(claim);
  return claim!;
});

const checkoutDestinations = {
  successUrl: "https://example.test/success",
  cancelUrl: "https://example.test/cancel",
  approvedReturnOrigins: ["https://example.test"],
};

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
it.effect("interrupts the invoice revision read with its Checkout verification", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedCheckoutCompleted(db);
    const transport = makeCheckoutCompletedTransport(seed);
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const session = yield* Effect.promise(() =>
      stripe.checkout.sessions.retrieve(seed.checkoutSessionId),
    );
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<boolean>();
    let continued = false;
    const before = yield* billingState(db);
    const verification = yield* verifyCheckoutActivation({
      stripe,
      session,
      operationId: seed.operationId,
      planVersionId: seed.planVersionId,
      stripeCustomerId: seed.stripeCustomerId,
      productId: seed.history.stripeProductId,
      priceId: seed.history.stripePriceId,
      terms: {
        productId: seed.history.stripeProductId,
        amountMinor: 2000n,
        currency: "usd",
        interval: "month",
        taxTreatment: "exclusive",
      },
      now: new Date(boundary),
      beforeInvoiceRead: Effect.fnUntraced(
        function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          continued = true;
          return null;
        },
        Effect.onExit((exit) =>
          Deferred.succeed(finished, Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)),
        ),
      ),
    }).pipe(Effect.forkChild);
    yield* Effect.gen(function* () {
      yield* Deferred.await(entered);
      // Interrupt after revision preparation has started.
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(verification);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    assert.isTrue(yield* Deferred.await(finished));
    assert.isFalse(continued);
    assert.deepStrictEqual(yield* billingState(db), before);
    assert(transport.requests.every((request) => request.method === "GET"));
  }),
);

function assertActivated(
  before: Effect.Success<ReturnType<typeof billingState>>,
  after: Effect.Success<ReturnType<typeof billingState>>,
  seed: Effect.Success<ReturnType<typeof seedCheckoutCompleted>>,
) {
  const assignments = after.subscriptions.filter((row) => row.customerId === seed.customerRowId);
  assert.lengthOf(assignments, 1);
  const assignment = assignments[0]!;
  assert.strictEqual(assignment.phase, "assigned");
  assert.strictEqual(assignment.planVersionId, seed.planVersionId);
  assert.isNotNull(assignment.activationSequence);
  assert.deepStrictEqual(assignment.effectiveAt, new Date(boundary));
  assert.deepStrictEqual(assignment.coverageEndsAt, new Date(renewalEndsAt));
  const allowances = after.entitlements.filter((row) => row.subscriptionId === assignment.id);
  assert.lengthOf(allowances, 2);
  assert(
    allowances.every(
      (row) =>
        after.productFeatures.find((inclusion) => inclusion.id === row.productFeatureId)?.limit ===
          10n && row.baseConsumed === 0n,
    ),
  );
  const features = new Map(after.features.map((row) => [row.id, row.featureId]));
  assert.sameMembers(
    allowances.map((row) => features.get(row.featureId)),
    ["continued", "fresh"],
  );
  const inclusions = after.productFeatures.filter(
    (row) => row.planVersionId === seed.planVersionId,
  );
  assert.sameMembers(
    allowances.map((row) => row.productFeatureId),
    inclusions.map((row) => row.id),
  );
  for (const row of allowances) {
    assert.strictEqual(row.customerId, seed.customerRowId);
    assert.strictEqual(
      row.featureId,
      inclusions.find((inclusion) => inclusion.id === row.productFeatureId)!.featureId,
    );
  }
  const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
  assert.strictEqual(operation.outcome, "accepted");
  assert.strictEqual(operation.resultAssignmentId, assignment.id);
  assert.strictEqual(operation.subscriptionId, seed.subscriptionId);
  assert.strictEqual(operation.checkoutSessionId, seed.checkoutSessionId);
  assert.strictEqual(operation.accountId, seed.input.accountId);
  assert.strictEqual(operation.livemode, seed.input.livemode);
  for (const key of [
    "pendingRequestId",
    "pendingFirstAttemptAt",
    "pendingSenderRevision",
    "pendingKind",
    "pendingSuccessUrl",
    "pendingCancelUrl",
    "pendingTargetId",
    "pendingProrationSecond",
    "pendingSourcePhase",
  ] as const)
    assert.isNull(operation[key], key);
  assert.lengthOf(after.stripeInvoices, 1);
  assert.strictEqual(after.stripeInvoices[0]!.invoiceId, "in_checkout");
  assert.strictEqual(after.stripeInvoices[0]!.amountPaid, 2000n);
  const invoice = after.stripeInvoices[0]!;
  assert.strictEqual(invoice.customerId, seed.customerRowId);
  assert.strictEqual(invoice.status, "paid");
  assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
  assert.deepStrictEqual(
    after.subscriptions.filter((row) => row.customerId !== seed.customerRowId),
    before.subscriptions,
  );
  assert.deepStrictEqual(
    after.entitlements.filter((row) => row.subscriptionId !== assignment.id),
    before.entitlements,
  );
}

const seedUnsentCheckout = Effect.fnUntraced(function* (
  db: JazzDb,
  seed: Effect.Success<ReturnType<typeof seedCheckoutCompleted>>,
) {
  const versions = yield* retainCatalogVersions(db, app, {
    taxTreatment: "exclusive",
    plans: [plan({ id: "unsent", price: { amount: 20, interval: "month" }, includes: [] })],
  });
  yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_stripe_product, {
      planId: "unsent",
      planVersionId: versions[0]!.id,
      stripeProductId: "prod_unsent",
      stripePriceId: "price_unsent",
      publicationScope: "acct_local:false",
      mappingVerifiedAt: new Date(boundary),
    }),
  );
  yield* acceptReadyVersions(db, app, versions, () => Effect.void);
  return yield* db.serializableTransaction((tx) =>
    insertPurchase(
      tx,
      {
        customerId: seed.customerRowId,
        planVersionId: versions[0]!.id,
        requestKey: crypto.randomUUID(),
        outcome: "unresolved",
        admittedAt: new Date(boundary),
      },
      {},
    ),
  );
});

// @lat: [[subscriptions#Qualifying settlement]]
// @lat: [[stripeExecution#Processing and recovery decisions]]
// Real Jazz storage and Stripe HTTP doubles. These are not live payment tests.
describe("checkout.session.completed acceptance", () => {
  // @lat: [[purchases#Reentry and replay]]
  // @lat: [[stripe#Integration scope and API version]]
  it.effect.each(["Product", "Price"] as const)(
    "rejects incomplete %s Checkout inputs without a POST or access",
    (location) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const [mapping] = yield* tx.all(
              app.synza_stripe_product.where({ planVersionId: seed.planVersionId }),
            );
            yield* tx.update(
              app.synza_stripe_product,
              mapping!.id,
              location === "Product" ? { stripeProductId: null } : { stripePriceId: null },
            );
          }),
        );
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        const posts: string[] = [];
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "checkout-excess-parameters-local",
          makeRequest: async (...args) => {
            const [, , path, method, , body] = args;
            const url = new URL(path, "https://stripe.invalid");
            if (url.pathname !== "/v1/checkout/sessions") {
              return transport.httpClient.makeRequest(...args);
            }
            // Empty recovery results allow the original request to be retried.
            // A successful POST response prevents transport errors from masking validation.
            if (method === "POST") posts.push(body);
            else assert.strictEqual(method, "GET");
            const data =
              method === "POST"
                ? structuredClone(transport.session)
                : { object: "list", data: [], has_more: false, url: url.pathname };
            return {
              getStatusCode: () => 200,
              getHeaders: () => ({}),
              getRawResponse: () => data,
              toJSON: async () => data,
              toStream: () => {
                throw new Error("Unexpected stream.");
              },
            };
          },
        };
        const result = yield* Effect.result(
          continueCheckoutPurchase(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient, maxNetworkRetries: 0 },
            },
            seed.operationId,
            checkoutDestinations,
          ),
        );
        assert.isEmpty(posts);
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert(result.failure instanceof SynzaError);
          assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
        }
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after, before);
      }),
  );

  it.effect(
    "accepts the captured purchase, Allowances, invoice and receipt atomically; duplicates do not read Stripe",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        let callbacks = 0;
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
          on: {
            "customer.updated": () => {
              callbacks++;
            },
          },
        };
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: true });
        const after = yield* billingState(db);
        assertActivated(before, after, seed);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        assert.isNull(after.webhookEvents[0]!.claimId);
        assertCompactedWebhookWork(after.webhookEvents[0]!);
        assert.strictEqual(callbacks, 1);
        const reads = transport.requests.length;
        assert.isAbove(reads, 0);
        const duplicate = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
        assert.strictEqual(duplicate.eventRowId, claim.eventRowId);
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: false });
        assert.deepStrictEqual(yield* billingState(db), after);
        assert.strictEqual(transport.requests.length, reads);
        assert.strictEqual(callbacks, 1);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect.each(["retained", "pruned", "wrongScope"] as const)(
    "checks %s correlation for host-accepted replay without repeating activation or provider reads",
    (evidence) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const transport = makeCheckoutCompletedTransport(seed);
        // Seed the provider result checkpoint that host continuation recovers.
        yield* db.serializableTransaction((tx) =>
          updateStripePurchase(tx, seed.operationId, {
            checkoutSessionId: seed.checkoutSessionId,
            subscriptionId: seed.subscriptionId,
          }),
        );
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        assert.strictEqual(
          (yield* continueCheckoutPurchase(options, seed.operationId, checkoutDestinations)).result
            .status,
          "accepted",
        );
        if (evidence !== "retained")
          yield* db.serializableTransaction((tx) =>
            updateStripePurchase(tx, seed.operationId, clearPurchaseAction),
          );
        const claim = yield* admit(
          db,
          evidence === "wrongScope"
            ? {
                ...seed.input,
                accountId: "acct_other",
              }
            : seed.input,
        );
        const before = yield* billingState(db);
        const reads = transport.requests.length;
        if (evidence === "wrongScope") {
          assert.strictEqual(
            (yield* Effect.flip(consumeCheckoutCompleted(options, claim))).code,
            "OUTCOME_UNKNOWN",
          );
          assert.deepStrictEqual(yield* billingState(db), before);
          assert.strictEqual(transport.requests.length, reads);
          return;
        }
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: false });
        const after = yield* billingState(db);
        assert.deepStrictEqual({ ...after, webhookEvents: [] }, { ...before, webhookEvents: [] });
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        assert.strictEqual(transport.requests.length, reads);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect(
    "does not grant access when Checkout is complete but the intended invoice is unpaid",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        transport.settlement.invoice.status = "uncollectible";
        const error = yield* Effect.flip(
          consumeCheckoutCompleted(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient: transport.httpClient },
            },
            claim,
          ),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.isFalse(error instanceof WebhookAcceptanceUnknown);
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        assert.strictEqual(after.webhookEvents[0]!.status, "processing");
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "unresolved",
        );
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect("rejects a replaced claim before provider reads", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCheckoutCompleted(db);
      yield* TestClock.setTime(boundary);
      const claim = yield* admit(db, seed.input);
      yield* TestClock.setTime(boundary + webhookClaimLeaseMilliseconds);
      const replacement = yield* claimWebhookEvent({ db, tables: app }, claim);
      assert.isNotNull(replacement);
      assert.notStrictEqual(replacement!.claimId, claim.claimId);
      const before = yield* billingState(db);
      const transport = makeCheckoutCompletedTransport(seed);
      const error = yield* Effect.flip(
        consumeCheckoutCompleted(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.isEmpty(transport.requests);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect.each(["claim", "input", "request"] as const)(
    "fences changed %s during provider verification before accepting access",
    (changed) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const transport = makeCheckoutCompletedTransport(seed);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforeSessionRead = () =>
          runWithServices(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
        const worker = yield* Effect.forkChild(
          Effect.flip(
            consumeCheckoutCompleted(
              {
                db,
                tables: app,
                apiKey: "unused-local-key",
                stripeConfig: { httpClient: transport.httpClient },
              },
              claim,
            ),
          ),
        );
        yield* Deferred.await(entered);
        if (changed === "claim") {
          yield* TestClock.setTime(boundary + webhookClaimLeaseMilliseconds);
          const replacement = yield* claimWebhookEvent({ db, tables: app }, claim);
          assert.isNotNull(replacement);
          assert.notStrictEqual(replacement!.claimId, claim.claimId);
        } else if (changed === "input") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
              workKind: "checkoutCompleted",
              checkoutSessionId: "cs_substituted",
              stripeCustomerId: seed.input.stripeCustomerId,
              subscriptionId: seed.input.subscriptionId,
              operationId: seed.input.operationId,
              planVersionId: seed.input.planVersionId,
              metadataRequestId: seed.input.metadataRequestId,
            }),
          );
        } else {
          yield* db.serializableTransaction((tx) =>
            updateStripePurchase(tx, seed.operationId, {
              pendingKind: "checkout",
              pendingSuccessUrl: "https://example.test/substituted",
              pendingCancelUrl: checkoutDestinations.cancelUrl,
            }),
          );
        }
        const before = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const error = yield* Fiber.join(worker);
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, changed === "request" ? "OUTCOME_UNKNOWN" : "CONFLICT");
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        assert.deepStrictEqual(after.webhookEvents, before.webhookEvents);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect.each(["removal", "request", "session", "host"] as const)(
    "rechecks %s after activation evidence captured the original purchase",
    (changed) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        // Both workers recover this same known Session; neither may create one.
        yield* db.serializableTransaction((tx) =>
          updateStripePurchase(tx, seed.operationId, {
            checkoutSessionId: seed.checkoutSessionId,
            subscriptionId: seed.subscriptionId,
          }),
        );
        const claim = yield* admit(db, seed.input);
        const transport = makeCheckoutCompletedTransport(seed);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.settlement.beforeInvoiceRead = () =>
          runWithServices(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const worker = yield* Effect.forkChild(
          Effect.result(consumeCheckoutCompleted(options, claim)),
        );
        yield* Deferred.await(entered);
        const before = yield* billingState(db);
        if (changed === "removal") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_customers, seed.customerRowId, {
              removalId: crypto.randomUUID(),
            }),
          );
        } else if (changed === "request") {
          yield* db.serializableTransaction((tx) =>
            updateStripePurchase(tx, seed.operationId, {
              pendingFirstAttemptAt: new Date(boundary - 1000),
            }),
          );
        } else if (changed === "session") {
          yield* db.serializableTransaction((tx) =>
            updateStripePurchase(tx, seed.operationId, {
              checkoutSessionId: "cs_conflicting_result",
            }),
          );
        } else {
          const host = makeCheckoutCompletedTransport(seed);
          assert.strictEqual(
            (yield* continueCheckoutPurchase(
              {
                ...options,
                stripeConfig: { httpClient: host.httpClient },
              },
              seed.operationId,
              checkoutDestinations,
            )).result.status,
            "accepted",
          );
          assert(host.requests.every((request) => request.method === "GET"));
        }
        const settled = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(worker);
        const after = yield* billingState(db);
        if (changed === "host") {
          assert.strictEqual(result._tag, "Success");
          if (result._tag === "Success") assert.deepStrictEqual(result.success, { changed: false });
          assertActivated(before, after, seed);
          assert.strictEqual(after.webhookEvents[0]!.status, "processed");
          assert.deepStrictEqual(after.subscriptions, settled.subscriptions);
          assert.deepStrictEqual(after.entitlements, settled.entitlements);
          assert.deepStrictEqual(after.stripeInvoices, settled.stripeInvoices);
        } else {
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert(result.failure instanceof SynzaError);
            assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
          }
          assert.deepStrictEqual(after, settled);
          assert.deepStrictEqual(after.subscriptions, before.subscriptions);
          assert.deepStrictEqual(after.entitlements, before.entitlements);
          assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        }
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect.each(["missing", "reused"] as const)(
    "blocks %s original Customer correlation before any provider call",
    (state) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        // Deliberately broken storage linkage, not a verified removal fixture.
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.delete(app.synza_customers, seed.customerRowId);
            if (state === "reused") {
              const replacement = yield* tx.insert(app.synza_customers, {
                customerId: seed.customerId,
              });
              assert.notStrictEqual(replacement.id, seed.customerRowId);
            }
          }),
        );
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        const error = yield* Effect.flip(
          consumeCheckoutCompleted(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient: transport.httpClient },
            },
            claim,
          ),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.isEmpty(transport.requests);
      }),
  );

  it.effect("replaces the captured Free assignment without canceling a provider source", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCheckoutCompleted(db);
      yield* TestClock.setTime(boundary);
      const sourceId = yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const id = yield* activateFreeAssignment(tx, app, {
            customerRowId: seed.customerRowId,
            planVersionId: seed.history.freeVersionId,
            sourceAssignmentId: null,
            now: new Date(boundary - 1000),
          });
          yield* tx.update(app.synza_purchases, seed.operationId, {
            sourceAssignmentId: id,
          });
          return id;
        }),
      );
      const claim = yield* admit(db, seed.input);
      const transport = makeCheckoutCompletedTransport(seed);
      assert.deepStrictEqual(
        yield* consumeCheckoutCompleted(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
        { changed: true },
      );
      const after = yield* billingState(db);
      const assignments = after.subscriptions.filter(
        (row) => row.customerId === seed.customerRowId,
      );
      assert.lengthOf(assignments, 2);
      const source = assignments.find((row) => row.id === sourceId)!;
      const target = assignments.find((row) => row.id !== sourceId)!;
      assert.strictEqual(source.phase, "ended");
      assert.deepStrictEqual(source.endedAt, new Date(boundary));
      assert.strictEqual(target.phase, "assigned");
      assert.strictEqual(target.sourceAssignmentId, sourceId);
      assert.strictEqual(target.planVersionId, seed.planVersionId);
      assert.strictEqual(target.activationSequence, source.endSequence);
      assert.lengthOf(
        after.entitlements.filter((row) => row.subscriptionId === target.id),
        2,
      );
      assert.strictEqual(after.webhookEvents[0]!.status, "processed");
      assert(transport.requests.every((request) => request.method === "GET"));
    }),
  );

  it.effect.each(["invoice", "completion"] as const)(
    "rolls back activation when %s persistence fails and accepts one activation on reentry",
    (failedWrite) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        let injected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                insert: Effect.fnUntraced(function* (table, data, options) {
                  const result = yield* tx.insert(table, data, options);
                  if (failedWrite === "invoice" && Object.is(table, app.synza_stripe_invoice)) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "insert",
                      cause: new Error("Injected invoice failure."),
                    });
                  }
                  return result;
                }),
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (failedWrite === "completion" && id === claim.eventRowId) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Injected completion failure."),
                    });
                  }
                }),
              }),
            ),
        };
        const options = {
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const error = yield* Effect.flip(
          consumeCheckoutCompleted({ ...options, db: failing }, claim),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.isTrue(injected);
        const afterFailure = yield* billingState(db);
        assert.deepStrictEqual(afterFailure.subscriptions, before.subscriptions);
        assert.deepStrictEqual(afterFailure.entitlements, before.entitlements);
        assert.deepStrictEqual(afterFailure.stripeInvoices, before.stripeInvoices);
        assert.deepStrictEqual(afterFailure.webhookEvents, before.webhookEvents);
        yield* consumeCheckoutCompleted({ ...options, db }, claim);
        const after = yield* billingState(db);
        assertActivated(before, after, seed);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect("reports lost acceptance confirmation and replays accepted access without reads", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCheckoutCompleted(db);
      yield* TestClock.setTime(boundary);
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      const transport = makeCheckoutCompletedTransport(seed);
      let completed = false;
      const uncertain: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db
            .serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (id === claim.eventRowId) completed = true;
                }),
              }),
            )
            .pipe(
              Effect.filterOrFail(
                () => !completed,
                () =>
                  new JazzError({
                    operation: "serializableTransaction",
                    cause: new Error("Injected lost acceptance confirmation."),
                  }),
              ),
            ),
      };
      const options = {
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      };
      const error = yield* Effect.flip(
        consumeCheckoutCompleted({ ...options, db: uncertain }, claim),
      );
      assert(error instanceof WebhookAcceptanceUnknown);
      const after = yield* billingState(db);
      assertActivated(before, after, seed);
      assert.strictEqual(after.webhookEvents[0]!.status, "processed");
      const reads = transport.requests.length;
      assert.deepStrictEqual(yield* consumeCheckoutCompleted({ ...options, db }, claim), {
        changed: false,
      });
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.strictEqual(transport.requests.length, reads);
      assert(transport.requests.every((request) => request.method === "GET"));
    }),
  );

  // @lat: [[stripeExecution#Customer removal coordination]]
  it.effect("preserves host removal of an unsent purchase without a provider association", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCheckoutCompleted(db);
      const removalId = crypto.randomUUID();
      // The fixture has issued no Stripe requests. Select its admission-only
      // state before any provider association or Checkout request was accepted.
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
          yield* updateStripePurchase(tx, seed.operationId, {
            ...clearPurchaseAction,
          });
          const rows = yield* tx.all(
            app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
          );
          yield* tx.delete(app.synza_stripe_customer, rows[0]!.id);
        }),
      );
      const before = yield* billingState(db);
      const transport = makeCheckoutCompletedTransport(seed);
      yield* removeStripeCustomer(
        {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        },
        seed.customerRowId,
        removalId,
      );
      const after = yield* billingState(db);
      const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.strictEqual(operation.outcome, "closedWithoutActivation");
      assert.strictEqual(operation.terminalReason, "REMOVAL_BEFORE_CHECKOUT");
      assert.deepStrictEqual(after.customers, before.customers);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.isEmpty(transport.requests);
    }),
  );

  // @lat: [[stripeExecution#Customer removal coordination]]
  it.effect(
    "keeps disabled access closed and completes cleanup with exact original Checkout proof",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const removalId = crypto.randomUUID();
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            yield* updateStripePurchase(tx, seed.operationId, {
              pendingSenderRevision: null,
            });
          }),
        );
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        transport.removal = true;
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        assert.strictEqual(
          (yield* Effect.flip(consumeCheckoutCompleted(options, claim))).code,
          "OUTCOME_UNKNOWN",
        );
        const blocked = yield* billingState(db);
        assert.deepStrictEqual(blocked.subscriptions, before.subscriptions);
        assert.deepStrictEqual(blocked.entitlements, before.entitlements);
        assert.deepStrictEqual(blocked.stripeInvoices, before.stripeInvoices);
        assert.isNull(
          blocked.stripeSubscriptions.find((row) => row.id === seed.operationId)!
            .pendingSenderRevision,
        );
        assert.isEmpty(transport.requests.filter((request) => request.method !== "GET"));
        yield* db.serializableTransaction((tx) =>
          updateStripePurchase(tx, seed.operationId, {
            pendingSenderRevision: crypto.randomUUID(),
          }),
        );
        assert.deepStrictEqual(
          yield* consumeCheckoutCompleted(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient: transport.httpClient },
            },
            claim,
          ),
          { changed: false },
        );
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        assert.strictEqual(
          after.customers.find((row) => row.id === seed.customerRowId)!.removalId,
          removalId,
        );
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "confirmedFailure",
        );
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.terminalReason,
          "CUSTOMER_REMOVED",
        );
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        assert.strictEqual(transport.settlement.subscription.status, "canceled");
        assert.deepStrictEqual(
          transport.requests.filter((request) => request.method !== "GET"),
          [{ method: "DELETE", path: `/v1/customers/${seed.stripeCustomerId}` }],
        );
      }),
  );

  it.effect.each(["owned", "replaced", "completionFailure"] as const)(
    "retains cleanup evidence with an %s claim and never activates the disabled Customer",
    (ownership) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        const unsent = yield* seedUnsentCheckout(db, seed);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const removalId = crypto.randomUUID();
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_customers, seed.customerRowId, { removalId }),
        );
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        transport.removal = true;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        if (ownership === "replaced") {
          transport.beforeCustomerDelete = () =>
            runWithServices(
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            );
        }
        let rejected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (id === claim.eventRowId) {
                    rejected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Injected removal completion failure."),
                    });
                  }
                }),
              }),
            ),
        };
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        let reentry = claim;
        const worker = yield* Effect.forkChild(
          Effect.result(
            consumeCheckoutCompleted(
              {
                ...options,
                db: ownership === "completionFailure" ? failing : db,
              },
              claim,
            ),
          ),
        );
        if (ownership === "replaced") {
          yield* Deferred.await(entered);
          yield* TestClock.setTime(boundary + webhookClaimLeaseMilliseconds);
          const replacement = yield* claimWebhookEvent({ db, tables: app }, claim);
          assert.isNotNull(replacement);
          assert.notStrictEqual(replacement!.claimId, claim.claimId);
          reentry = replacement!;
          yield* Deferred.succeed(release, undefined);
        }
        const result = yield* Fiber.join(worker);
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        assert.strictEqual(
          after.customers.find((row) => row.id === seed.customerRowId)!.removalId,
          removalId,
        );
        const association = after.stripeCustomers.find(
          (row) => row.customerId === seed.customerRowId,
        )!;
        assert.deepInclude(readCustomerAction(association), {
          phase: "deleteVerified",
          senderStopped: true,
          targetId: seed.stripeCustomerId,
        });
        assert.strictEqual(transport.settlement.subscription.status, "canceled");
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        if (ownership === "owned") {
          assert.strictEqual(result._tag, "Success");
          assert.strictEqual(operation.outcome, "confirmedFailure");
          assert.strictEqual(operation.terminalReason, "CUSTOMER_REMOVED");
          assert.strictEqual(after.webhookEvents[0]!.status, "processed");
          assert.strictEqual(
            after.stripeSubscriptions.find((row) => row.id === unsent.id)!.outcome,
            "closedWithoutActivation",
          );
          assert.strictEqual(
            after.stripeSubscriptions.find((row) => row.id === unsent.id)!.terminalReason,
            "REMOVAL_BEFORE_CHECKOUT",
          );
        } else {
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert(result.failure instanceof SynzaError);
            assert.strictEqual(
              result.failure.code,
              ownership === "replaced" ? "CONFLICT" : "SERVICE_UNAVAILABLE",
            );
          }
          assert.strictEqual(operation.outcome, "unresolved");
          assert.strictEqual(after.webhookEvents[0]!.status, "processing");
          assert.isNotNull(after.webhookEvents[0]!.workKind);
          assert.deepStrictEqual(
            after.stripeSubscriptions.find((row) => row.id === unsent.id),
            {
              ...before.stripeSubscriptions.find((row) => row.id === unsent.id),
              clearancePhase: "removalBeforeCheckout",
            },
          );
          if (ownership === "completionFailure") {
            assert.isTrue(rejected);
            assert.deepStrictEqual(after.webhookEvents, before.webhookEvents);
          }
          // Cleanup proof survives rejected business acceptance. Reentry accepts
          // purchase closure and receipt together under the current claim.
          assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, reentry), {
            changed: false,
          });
          const recovered = yield* billingState(db);
          assert.strictEqual(
            recovered.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
            "confirmedFailure",
          );
          const closedUnsent = recovered.stripeSubscriptions.find((row) => row.id === unsent.id)!;
          assert.strictEqual(closedUnsent.outcome, "closedWithoutActivation");
          assert.strictEqual(closedUnsent.terminalReason, "REMOVAL_BEFORE_CHECKOUT");
          assert.strictEqual(recovered.webhookEvents[0]!.status, "processed");
          assert.deepStrictEqual(recovered.subscriptions, before.subscriptions);
          assert.deepStrictEqual(recovered.entitlements, before.entitlements);
          assert.deepStrictEqual(recovered.stripeInvoices, before.stripeInvoices);
        }
        const mutations = transport.requests.filter((request) => request.method !== "GET");
        assert.deepStrictEqual(
          mutations.map(({ method, path }) => ({ method, path: path.split("?")[0] })),
          [
            {
              method: "DELETE",
              path: `/v1/customers/${seed.stripeCustomerId}`,
            },
          ],
        );
      }),
  );

  // @lat: [[stripeExecution#Customer removal coordination]]
  it.effect(
    "recovers Customer deletion after its evidence checkpoint fails without another mutation",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const removalId = crypto.randomUUID();
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            // Start from the retained Checkout result; only deletion evidence fails.
            yield* updateStripePurchase(tx, seed.operationId, {
              checkoutSessionId: seed.checkoutSessionId,
              subscriptionId: seed.subscriptionId,
            });
          }),
        );
        const before = yield* billingState(db);
        const transport = makeCheckoutCompletedTransport(seed);
        transport.removal = true;
        let rejected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (!Object.is(table, app.synza_stripe_customer)) return;
                  const rows = yield* tx.all(
                    app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
                  );
                  if (rows[0]?.pendingPhase === "deleteVerified") {
                    rejected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Injected deletion evidence failure."),
                    });
                  }
                }),
              }),
            ),
        };
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const error = yield* Effect.flip(
          consumeCheckoutCompleted({ ...options, db: failing }, claim),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.isTrue(rejected);
        const failed = yield* billingState(db);
        assert.deepStrictEqual(failed.customers, before.customers);
        assert.deepStrictEqual(failed.subscriptions, before.subscriptions);
        assert.deepStrictEqual(failed.entitlements, before.entitlements);
        assert.deepStrictEqual(failed.stripeInvoices, before.stripeInvoices);
        assert.deepStrictEqual(failed.stripeSubscriptions, before.stripeSubscriptions);
        assert.deepStrictEqual(failed.webhookEvents, before.webhookEvents);
        const association = failed.stripeCustomers.find(
          (row) => row.customerId === seed.customerRowId,
        )!;
        assert.strictEqual(
          failed.customers.find((row) => row.id === seed.customerRowId)!.removalId,
          removalId,
        );
        const deletion = readCustomerAction(association)!;
        assert.strictEqual(deletion.phase, "deleteRequested");
        assert.isTrue(deletion.senderStopped);
        assert.strictEqual(deletion.targetId, seed.stripeCustomerId);
        assert.deepStrictEqual(
          transport.requests.filter((request) => request.method !== "GET"),
          [{ method: "DELETE", path: `/v1/customers/${seed.stripeCustomerId}` }],
        );
        const mutations = transport.requests.filter((request) => request.method !== "GET");
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: false });
        const recovered = yield* billingState(db);
        const recoveredAssociation = recovered.stripeCustomers.find(
          (row) => row.id === association.id,
        )!;
        assert.deepInclude(readCustomerAction(recoveredAssociation), {
          requestId: deletion.requestId,
          phase: "deleteVerified",
          senderStopped: true,
          targetId: seed.stripeCustomerId,
        });
        assert.strictEqual(
          recovered.customers.find((row) => row.id === seed.customerRowId)!.removalId,
          removalId,
        );
        assert.deepStrictEqual(recovered.customers, before.customers);
        assert.deepStrictEqual(recovered.subscriptions, before.subscriptions);
        assert.deepStrictEqual(recovered.entitlements, before.entitlements);
        assert.deepStrictEqual(recovered.stripeInvoices, before.stripeInvoices);
        const operation = recovered.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(operation.outcome, "confirmedFailure");
        assert.strictEqual(operation.terminalReason, "CUSTOMER_REMOVED");
        assert.strictEqual(transport.settlement.subscription.status, "canceled");
        assert.strictEqual(recovered.webhookEvents[0]!.status, "processed");
        assert.deepStrictEqual(
          transport.requests.filter((request) => request.method !== "GET"),
          mutations,
        );
      }),
  );

  it.effect(
    "recovers signed Checkout completion from SQLite after restart without redelivery",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "synza-checkout-completed-"))),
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
        const signingSecret = "whsec_checkout_completed_fixture";
        const retained = yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* open();
            const seed = yield* seedCheckoutCompleted(db);
            yield* TestClock.setTime(boundary);
            const transport = makeCheckoutCompletedTransport(seed);
            const ingress = makeStripeWebhookIngress({
              db,
              tables: app,
              apiKey: "unused-local-key",
              signingSecret,
              stripeConfig: { httpClient: transport.httpClient },
              destination: { accountId: "acct_local", livemode: false },
            });
            const identities = seed.input;
            const payload = JSON.stringify({
              id: identities.eventId,
              object: "event",
              type: identities.type,
              api_version: identities.apiVersion,
              livemode: false,
              data: { object: transport.session },
            });
            const request = new Request("https://app.example/synza/webhook", {
              method: "POST",
              body: payload,
              headers: {
                "stripe-signature": Stripe.webhooks.generateTestHeaderString({
                  payload,
                  secret: signingSecret,
                }),
              },
            });
            assert.strictEqual((yield* ingress(request)).status, 200);
            assert.isEmpty(transport.requests);
            const before = yield* billingState(db);
            assert.strictEqual(before.webhookEvents[0]!.status, "pending");
            const { kind, eventId, type, apiVersion, accountId, livemode, ...correlation } =
              seed.input;
            assert.deepInclude(before.webhookEvents[0]!, {
              eventId,
              type,
              apiVersion,
              accountId,
              livemode,
            });
            assert.deepInclude(before.webhookEvents[0]!, { workKind: kind, ...correlation });
            return { seed, before };
          }),
        );
        const db = yield* open();
        assert.deepStrictEqual(yield* billingState(db), retained.before);
        const transport = makeCheckoutCompletedTransport(retained.seed);
        yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused-local-key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
        });
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: retained.seed.input.eventId,
              }),
            )
            .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
        );
        const after = yield* billingState(db);
        assertActivated(retained.before, after, retained.seed);
        assert.strictEqual(after.webhookEvents[0]!.id, retained.before.webhookEvents[0]!.id);
        assert.deepStrictEqual(
          after.webhookEvents[0]!.receivedAt,
          retained.before.webhookEvents[0]!.receivedAt,
        );
        assertCompactedWebhookWork(after.webhookEvents[0]!);
        assert.strictEqual(after.webhookEvents[0]!.attemptCount, 1);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );
});
