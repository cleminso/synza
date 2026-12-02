import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { plan } from "synza";
import { acceptReadyVersions, retainCatalogVersions, upsertCustomer } from "synza/effect";

import {
  operationMetadataKey,
  productMetadataKey,
  requestMetadataKey,
  versionMetadataKey,
} from "#checkout/purchase.storage.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { subscribe } from "#subscription/subscribe.command.ts";

import {
  billingState,
  openWebhookStore,
  startStripeBilling,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import {
  makeCheckoutCompletedTransport,
  seedCheckoutCompleted,
} from "../fixtures/checkoutCompleted.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { boundary } from "../fixtures/scheduledFree.fixture.ts";

const checkoutRoute = "/v1/checkout/sessions";

// @lat: [[storage#Purchase admission]]
// @lat: [[purchases#Identity and captured intent]]
// @lat: [[purchases#Reentry and replay]]
// Real Jazz acceptance with a local Stripe HTTP double, not live payment evidence.
it.effect(
  "rolls back rejected paid admission before creating Checkout and replays its captured continuation without another POST",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      yield* TestClock.setTime(boundary);
      const [version] = yield* retainCatalogVersions(db, app, {
        taxTreatment: "exclusive",
        plans: [plan({ id: "paid", price: { amount: 20, interval: "month" }, includes: [] })],
      });
      const history = {
        paidVersionId: version!.id,
        stripeProductId: "prod_creation",
        stripePriceId: "price_creation",
      };
      const customerId = "checkout-creation-customer";
      const stripeCustomerId = "cus_creation";
      const checkoutSessionId = "cs_creation";
      const paymentUrl = "https://checkout.stripe.com/c/pay/cs_creation";
      const now = new Date(boundary);
      // Seeded publication evidence keeps this Checkout test independent of allowance renewal.
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_product, {
          planId: "paid",
          planVersionId: history.paidVersionId,
          stripeProductId: history.stripeProductId,
          stripePriceId: history.stripePriceId,
          publicationScope: "acct_local:false",
          mappingVerifiedAt: now,
        }),
      );
      yield* acceptReadyVersions(db, app, [version!], (tx) =>
        Effect.gen(function* () {
          const mappings = yield* tx.all(
            app.synza_stripe_product.where({ planVersionId: history.paidVersionId }),
          );
          assert.lengthOf(mappings, 1);
          assert.strictEqual(mappings[0]!.stripePriceId, history.stripePriceId);
        }),
      );
      yield* upsertCustomer(
        db,
        app,
        { id: customerId },
        {
          occupiedPlanVersions: () => Effect.succeed([]),
          synchronize: () => Effect.die("Unexpected fixture synchronization."),
          cleanUp: () => Effect.die("Unexpected fixture cleanup."),
          deleteOwnedRecords: () => Effect.die("Unexpected fixture deletion."),
        },
      );
      const customer = (yield* db.all(app.synza_customers.where({ customerId })))[0]!;
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          customerId: customer.id,
          stripeCustomerId,
          accountId: "acct_local",
          livemode: false,
        }),
      );
      const before = yield* billingState(db);
      assert.isEmpty(before.stripeSubscriptions.filter((row) => row.customerId === customer.id));
      assert.isEmpty(before.subscriptions.filter((row) => row.customerId === customer.id));
      const input = {
        customerId,
        planId: "paid",
        requestKey: "initial-paid-checkout",
        successUrl: "/success",
        cancelUrl: "/cancel",
      };
      const requests: Array<{
        method: string;
        path: string;
        headers: Record<string, string | number | string[]>;
        body: string;
      }> = [];
      const forbiddenMutations: string[] = [];
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      let admitted: Effect.Success<ReturnType<typeof billingState>> | undefined;
      let session: Record<string, unknown> | undefined;
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "checkout-creation-local",
        makeRequest: async (_host, _port, path, method, headers, body) => {
          // Record before routing so swallowed transport failures cannot hide mutations.
          requests.push({ method, path, headers: { ...headers }, body });
          const url = new URL(path, "https://stripe.invalid");
          let data: unknown;
          if (method === "POST" && url.pathname === checkoutRoute) {
            assert.isUndefined(session, "Checkout must be created only once.");
            admitted = await run(billingState(db));
            const operations = admitted.stripeSubscriptions.filter(
              (row) => row.customerId === customer.id,
            );
            assert.lengthOf(operations, 1);
            const operation = operations[0]!;
            assert.strictEqual(operation.requestKey, input.requestKey);
            assert.strictEqual(operation.outcome, "unresolved");
            const request = operation.action!;
            const parameters = new URLSearchParams(body);
            assert.deepStrictEqual(
              [...parameters].filter(([key]) => key.startsWith("allowed_payment_method_types")),
              [["allowed_payment_method_types[0]", "card"]],
            );
            assert.strictEqual(parameters.get("adaptive_pricing[enabled]"), "false");
            assert.strictEqual(parameters.get("client_reference_id"), operation.id);
            assert.strictEqual(
              parameters.get(`metadata[${requestMetadataKey}]`),
              request.requestId,
            );
            assert.strictEqual(headers["Idempotency-Key"], request.requestId);
            const metadata = Object.fromEntries(
              [
                operationMetadataKey,
                versionMetadataKey,
                requestMetadataKey,
                productMetadataKey,
              ].map((key) => [key, parameters.get(`metadata[${key}]`)]),
            );
            session = {
              id: checkoutSessionId,
              object: "checkout.session",
              mode: parameters.get("mode"),
              customer: parameters.get("customer"),
              subscription: null,
              invoice: null,
              livemode: false,
              status: "open",
              payment_status: "unpaid",
              currency: parameters.get("currency"),
              client_reference_id: parameters.get("client_reference_id"),
              metadata,
              payment_method_types: ["card"],
              success_url: parameters.get("success_url"),
              cancel_url: parameters.get("cancel_url"),
              url: paymentUrl,
              expires_at: boundary / 1000 + 1800,
            };
            data = session;
          } else if (method !== "GET") {
            forbiddenMutations.push(`${method} ${path}`);
            throw new Error(`Unexpected Stripe mutation: ${method} ${path}`);
          } else if (url.pathname === "/v1/account") {
            data = { id: "acct_local", object: "account" };
          } else if (url.pathname === "/v1/balance") {
            data = { object: "balance", livemode: false };
          } else if (url.pathname === `${checkoutRoute}/${checkoutSessionId}` && session) {
            data = session;
          } else {
            throw new Error(`Unexpected Stripe read: ${path}`);
          }
          const snapshot = structuredClone(data);
          return {
            getStatusCode: () => 200,
            getHeaders: () => ({}),
            getRawResponse: () => snapshot,
            toJSON: async () => snapshot,
            toStream: () => {
              throw new Error("Unexpected stream.");
            },
          };
        },
      };
      let rejectExtension = true;
      const admissionDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              insert: Effect.fnUntraced(function* (table, data, options) {
                if (rejectExtension && Object.is(table, app.synza_stripe_subscription)) {
                  rejectExtension = false;
                  assert.lengthOf(
                    yield* tx.all(
                      app.synza_purchases.where({
                        customerId: customer.id,
                        requestKey: input.requestKey,
                      }),
                    ),
                    1,
                  );
                  return yield* new JazzError({
                    operation: "insert",
                    cause: "Injected purchase extension failure.",
                  });
                }
                return yield* tx.insert(table, data, options);
              }),
            }),
          ),
      };
      const billing = yield* startStripeBilling({
        db: admissionDb,
        tables: app,
        apiKey: "unused-local-key",
        signingSecret: "whsec_creation",
        stripeConfig: { httpClient, maxNetworkRetries: 0 },
        returnUrlBase: "https://example.test",
        approvedReturnOrigins: ["https://example.test"],
      });
      assert.strictEqual(
        (yield* Effect.flip(billing.effects.subscribe(input))).code,
        "SERVICE_UNAVAILABLE",
      );
      assert.isFalse(rejectExtension);
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.isTrue(requests.every((request) => request.method === "GET"));
      const result = yield* billing.effects.subscribe(input);
      assert.deepStrictEqual(result, {
        status: "interaction_required",
        paymentUrl,
        requiredAction: null,
      });
      assert.isDefined(admitted);
      const after = yield* billingState(db);
      const operations = after.stripeSubscriptions.filter((row) => row.customerId === customer.id);
      assert.lengthOf(operations, 1);
      const operation = operations[0]!;
      assert.strictEqual(
        operation.id,
        admitted!.stripeSubscriptions.find((row) => row.customerId === customer.id)!.id,
      );
      assert.strictEqual(operation.planVersionId, history.paidVersionId);
      assert.strictEqual(operation.requestKey, input.requestKey);
      assert.strictEqual(operation.requestedTransition, "selectPlan");
      assert.strictEqual(operation.requestedPlanId, "paid");
      assert.strictEqual(operation.outcome, "unresolved");
      assert.strictEqual(operation.checkoutSessionId, checkoutSessionId);
      assert.isNull(operation.subscriptionId);
      assert.isNull(operation.resultAssignmentId);
      const request = operation.action!;
      assert.strictEqual(request.observedResourceId, checkoutSessionId);
      assert.strictEqual(operation.accountId, "acct_local");
      assert.strictEqual(operation.livemode, false);
      assert.include(request, {
        accountId: "acct_local",
        livemode: false,
        observedResourceId: checkoutSessionId,
      });
      assert.notStrictEqual(request.requestId, input.requestKey);
      assert.deepStrictEqual<unknown>(request.parameters, {
        mode: "subscription",
        customer: stripeCustomerId,
        currency: "usd",
        allowed_payment_method_types: ["card"],
        adaptive_pricing: { enabled: false },
        allow_promotion_codes: false,
        client_reference_id: operation.id,
        line_items: [{ price: history.stripePriceId, quantity: 1 }],
        success_url: "https://example.test/success",
        cancel_url: "https://example.test/cancel",
        metadata: session!.metadata,
        subscription_data: { metadata: session!.metadata },
      });
      const posts = requests.filter((value) => value.method === "POST");
      assert.lengthOf(posts, 1);
      const post = posts[0]!;
      assert.strictEqual(post.path, checkoutRoute);
      assert.strictEqual(post.headers["Idempotency-Key"], request.requestId);
      assert.strictEqual(post.headers["Stripe-Version"], stripeApiVersion);
      const body = new URLSearchParams(post.body);
      assert.strictEqual(body.get("line_items[0][price]"), history.stripePriceId);
      assert.strictEqual(body.get("line_items[0][quantity]"), "1");
      for (const [key, value] of Object.entries({
        [operationMetadataKey]: operation.id,
        [versionMetadataKey]: history.paidVersionId,
        [requestMetadataKey]: request.requestId,
        [productMetadataKey]: history.stripeProductId,
      })) {
        assert.strictEqual(body.get(`metadata[${key}]`), value);
        assert.strictEqual(body.get(`subscription_data[metadata][${key}]`), value);
      }
      const purchases = after.purchases.filter((row) => row.customerId === customer.id);
      assert.lengthOf(purchases, 1);
      assert.deepStrictEqual(purchases[0], {
        id: operation.id,
        customerId: customer.id,
        requestKey: input.requestKey,
        planVersionId: history.paidVersionId,
        sourceAssignmentId: null,
        outcome: "unresolved",
        resultAssignmentId: null,
        admittedAt: now,
        terminalReason: null,
      });
      assert.deepStrictEqual(
        purchases,
        admitted!.purchases.filter((row) => row.customerId === customer.id),
      );
      const extensions = after.stripePurchaseExtensions.filter(
        (row) => row.purchaseId === operation.id,
      );
      const admittedExtensions = admitted!.stripePurchaseExtensions.filter(
        (row) => row.purchaseId === operation.id,
      );
      assert.lengthOf(extensions, 1);
      assert.lengthOf(admittedExtensions, 1);
      const extension = extensions[0]!;
      const admittedExtension = admittedExtensions[0]!;
      assert.notStrictEqual(extension.id, operation.id);
      assert.strictEqual(extension.checkoutSessionId, checkoutSessionId);
      assert.isNotNull(extension.pendingSenderRevision);
      assert.deepStrictEqual(
        {
          ...extension,
          checkoutSessionId: admittedExtension.checkoutSessionId,
          pendingSenderRevision: admittedExtension.pendingSenderRevision,
        },
        admittedExtension,
      );
      assert.deepStrictEqual(
        {
          ...after,
          purchases: after.purchases.filter((row) => row.customerId !== customer.id),
          stripePurchaseExtensions: after.stripePurchaseExtensions.filter(
            (row) => row.purchaseId !== operation.id,
          ),
          stripeSubscriptions: after.stripeSubscriptions.filter(
            (row) => row.customerId !== customer.id,
          ),
        },
        before,
      );
      const replayStartsAt = requests.length;
      assert.deepStrictEqual(
        yield* billing.effects.subscribe({
          ...input,
          successUrl: "/changed-success",
          cancelUrl: "/changed-cancel",
        }),
        result,
      );
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.isEmpty(forbiddenMutations);
      assert.lengthOf(
        requests.filter((value) => value.method === "POST"),
        1,
      );
      assert.isTrue(requests.slice(replayStartsAt).every((value) => value.method === "GET"));
      assert.isTrue(
        requests
          .slice(replayStartsAt)
          .some(
            (value) =>
              new URL(value.path, "https://stripe.invalid").pathname ===
              `${checkoutRoute}/${checkoutSessionId}`,
          ),
      );
      const restrictedBilling = yield* startStripeBilling({
        db,
        tables: app,
        apiKey: "unused-local-key",
        signingSecret: "whsec_creation",
        stripeConfig: { httpClient, maxNetworkRetries: 0 },
        returnUrlBase: "https://new.example.test",
        approvedReturnOrigins: ["https://new.example.test"],
      });
      const mutationsBeforeRestrictedReplay = requests.filter(
        (value) => value.method !== "GET",
      ).length;
      const forbidden = yield* Effect.flip(
        restrictedBilling.effects.subscribe({
          ...input,
          successUrl: "https://new.example.test/success",
          cancelUrl: "https://new.example.test/cancel",
        }),
      );
      assert.strictEqual(forbidden.code, "FORBIDDEN");
      assert.strictEqual(
        requests.filter((value) => value.method !== "GET").length,
        mutationsBeforeRestrictedReplay,
      );
      assert.deepStrictEqual(yield* billingState(db), after);
      session!.id = "cs_conflicting_result";
      const conflict = yield* Effect.flip(billing.effects.subscribe(input));
      assert.strictEqual(conflict.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.lengthOf(
        requests.filter((value) => value.method === "POST"),
        1,
      );
      assert.isEmpty(forbiddenMutations);
    }),
);

// @lat: [[billingApi#Return destinations]]
it.effect("accepts completed Checkout after its frozen return origins lose approval", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedCheckoutCompleted(db);
    yield* TestClock.setTime(boundary);
    yield* db.serializableTransaction((tx) =>
      updateStripePurchase(tx, seed.operationId, {
        checkoutSessionId: seed.checkoutSessionId,
      }),
    );
    const before = yield* billingState(db);
    const operation = before.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
    const transport = makeCheckoutCompletedTransport(seed);
    const result = yield* subscribe(
      {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
        approvedReturnOrigins: ["https://new.example.test"],
      },
      {
        customerId: seed.customerId,
        planId: "paid",
        requestKey: operation.requestKey!,
        successUrl: "https://new.example.test/success",
        cancelUrl: "https://new.example.test/cancel",
      },
    );
    assert.deepStrictEqual(result, {
      status: "accepted",
      paymentUrl: null,
      requiredAction: null,
    });
    const after = yield* billingState(db);
    const operations = after.stripeSubscriptions.filter(
      (row) => row.customerId === seed.customerRowId,
    );
    assert.lengthOf(operations, 1);
    assert.include(operations[0], {
      id: seed.operationId,
      outcome: "accepted",
      checkoutSessionId: seed.checkoutSessionId,
      subscriptionId: seed.subscriptionId,
    });
    const assignment = after.subscriptions.find(
      (row) => row.id === operations[0]!.resultAssignmentId,
    )!;
    assert.include(assignment, { phase: "assigned", planVersionId: seed.planVersionId });
    assert.deepStrictEqual(
      after.subscriptions.filter((row) => row.customerId !== seed.customerRowId),
      before.subscriptions,
    );
    assert.isTrue(
      transport.requests.some(
        (request) =>
          new URL(request.path, "https://stripe.invalid").pathname ===
          `${checkoutRoute}/${seed.checkoutSessionId}`,
      ),
    );
    assert.isTrue(transport.requests.every((request) => request.method === "GET"));
  }),
);
