import { ok, rejects } from "node:assert/strict";

import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { upsertCustomer } from "synza/effect";

import { readCustomerAction, customerSyncParameters } from "#customer/customerAction.model.ts";
import { synchronizeCustomer } from "#customer/syncStripeCustomer.command.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";

import { billingState, openWebhookStore, startStripeBilling } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { seedScheduledFree } from "../fixtures/scheduledFree.fixture.ts";

const customerId = "portal-customer";
const portalRoute = "/v1/billing_portal/sessions";
const portalUrl = "https://billing.stripe.com/p/session/local";
const returnUrl = "https://example.test/billing";
const portalOptions = {
  tables: app,
  apiKey: "unused-local-key",
  signingSecret: "whsec_portal",
  approvedReturnOrigins: ["https://example.test"],
};

const seedCustomer = Effect.fnUntraced(function* (db: JazzDb) {
  yield* upsertCustomer(
    db,
    app,
    {
      id: customerId,
      email: "billing@example.test",
      name: "Billing owner",
      metadata: { organization: "local" },
    },
    {
      occupiedPlanVersions: () => Effect.succeed([]),
      synchronize: () => Effect.die("Unexpected fixture synchronization."),
      cleanUp: () => Effect.die("Unexpected fixture cleanup."),
      deleteOwnedRecords: () => Effect.die("Unexpected fixture deletion."),
    },
  );
  return (yield* db.all(app.synza_customers.where({ customerId })))[0]!;
});

function makePortalTransport() {
  const requests: Array<{
    method: string;
    path: string;
    headers: Record<string, string | number | string[]>;
    body: string;
  }> = [];
  const transport: {
    requests: typeof requests;
    losePortalResponses: number;
    beforeCustomerCreate?: (() => Promise<void>) | undefined;
    beforePortal?: (() => Promise<void>) | undefined;
    portalResponse?: Record<string, unknown> | undefined;
    portalStatus: number;
  } = { requests, losePortalResponses: 0, portalStatus: 200 };
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "portal-local",
    makeRequest: async (_host, _port, path, method, headers, body) => {
      requests.push({ method, path, headers: { ...headers }, body });
      const url = new URL(path, "https://stripe.invalid");
      let data: unknown;
      if (method === "GET" && url.pathname === "/v1/account") {
        data = { id: "acct_local", object: "account" };
      } else if (method === "GET" && url.pathname === "/v1/balance") {
        data = { object: "balance", livemode: false };
      } else if (method === "POST" && url.pathname === "/v1/customers") {
        await transport.beforeCustomerCreate?.();
        const parameters = new URLSearchParams(body);
        data = {
          id: "cus_portal",
          object: "customer",
          livemode: false,
          email: parameters.get("email"),
          name: parameters.get("name"),
          metadata: Object.fromEntries(
            [...parameters]
              .filter(([key]) => key.startsWith("metadata["))
              .map(([key, value]) => [key.slice(9, -1), value]),
          ),
        };
      } else if (method === "POST" && url.pathname === portalRoute) {
        await transport.beforePortal?.();
        if (transport.losePortalResponses > 0) {
          transport.losePortalResponses--;
          throw new Error("Injected response loss: sk_secret_internal cus_sensitive");
        }
        data = {
          id: "bps_local",
          object: "billing_portal.session",
          customer: new URLSearchParams(body).get("customer"),
          return_url: new URLSearchParams(body).get("return_url"),
          url: portalUrl,
          livemode: false,
          ...transport.portalResponse,
        };
      } else {
        throw new Error(`Unexpected Stripe request: ${method} ${path}`);
      }
      return {
        getStatusCode: () => (url.pathname === portalRoute ? transport.portalStatus : 200),
        getHeaders: () => ({}),
        getRawResponse: () => data,
        toJSON: async () => data,
        toStream: () => {
          throw new Error("Unexpected stream.");
        },
      };
    },
  };
  return { transport, httpClient };
}

const associateCustomer = Effect.fnUntraced(function* (db: JazzDb, rowId: string) {
  const now = new Date(0);
  yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_stripe_customer, {
      customerId: rowId,
      stripeCustomerId: "cus_portal",
      recordedAt: now,
      updatedAt: now,
    }),
  );
});

// @lat: [[openCustomerPortal]]
// @lat: [[billingApi#Return destinations]]
// Real Jazz acceptance and Stripe SDK transport doubles, not live portal evidence.
describe("trusted configured Customer portal", () => {
  // @lat: [[stripe#Customer lifecycle]]
  it.effect("clears an explicit empty metadata key despite an empty effective checkpoint", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* seedCustomer(db);
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_customers, customer.id, { metadata: { clear: "" } });
          yield* tx.insert(app.synza_stripe_customer, {
            customerId: customer.id,
            stripeCustomerId: "cus_portal",
            syncedEmail: customer.email,
            syncedName: customer.name,
            syncedMetadata: {},
            profileSyncedAt: new Date(0),
            recordedAt: new Date(0),
            updatedAt: new Date(0),
          });
        }),
      );
      const remoteMetadata: Record<string, string> = { clear: "remote", unrelated: "preserve" };
      const { httpClient } = makePortalTransport();
      const makeRequest = httpClient.makeRequest;
      let sentClear = false;
      httpClient.makeRequest = async (...args) => {
        if (
          args[3] !== "POST" ||
          new URL(args[2], "https://stripe.invalid").pathname !== "/v1/customers/cus_portal"
        )
          return makeRequest(...args);
        const parameters = new URLSearchParams(args[5]);
        sentClear = parameters.has("metadata[clear]") && parameters.get("metadata[clear]") === "";
        for (const [key, value] of parameters) {
          if (!key.startsWith("metadata[")) continue;
          const name = key.slice(9, -1);
          if (value === "") delete remoteMetadata[name];
          else remoteMetadata[name] = value;
        }
        const data = {
          id: "cus_portal",
          object: "customer",
          livemode: false,
          email: customer.email,
          name: customer.name,
          metadata: remoteMetadata,
        };
        return {
          getStatusCode: () => 200,
          getHeaders: () => ({}),
          getRawResponse: () => data,
          toJSON: async () => data,
          toStream: () => {
            throw new Error("Unexpected stream.");
          },
        };
      };
      yield* synchronizeCustomer(
        { db, tables: app, apiKey: "unused-local-key", stripeConfig: { httpClient } },
        customer.id,
      );
      assert.isTrue(sentClear);
      assert.notProperty(remoteMetadata, "clear");
      assert.strictEqual(remoteMetadata.unrelated, "preserve");
      const state = yield* billingState(db);
      assert.deepStrictEqual(state.customers[0]!.metadata, { clear: "" });
      assert.deepStrictEqual(state.stripeCustomers[0]!.syncedMetadata, {});
      assert.isNull(state.stripeCustomers[0]!.pendingRequestId);
    }),
  );

  it.effect.each(["effect", "promise"] as const)(
    "reuses an association and returns only navigation on the %s surface despite an attached schedule",
    (surface) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
            subscriptionScheduleId: "sub_sched_portal",
          }),
        );
        const { transport, httpClient } = makePortalTransport();
        const callbacks: unknown[] = [];
        const billing = yield* startStripeBilling({
          ...portalOptions,
          db,
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
          returnUrlBase: "https://example.test",
          on: {
            "*": (event) => {
              callbacks.push(event);
            },
          },
        });
        const before = yield* billingState(db);
        const input = { customerId: seed.customerId, returnUrl: "/billing" };
        const result = yield* surface === "effect"
          ? billing.effects.customerPortal(input)
          : Effect.promise(() => billing.promise.customerPortal(input));
        assert.deepStrictEqual(result, { url: portalUrl });
        const posts = transport.requests.filter((request) => request.method === "POST");
        assert.lengthOf(posts, 1);
        assert.strictEqual(posts[0]!.path, portalRoute);
        assert.deepStrictEqual(Object.fromEntries(new URLSearchParams(posts[0]!.body)), {
          customer: seed.stripeCustomerId,
          return_url: returnUrl,
        });
        assert.isString(posts[0]!.headers["Idempotency-Key"]);
        assert.strictEqual(posts[0]!.headers["Stripe-Version"], stripeApiVersion);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.isEmpty(callbacks);
      }),
  );

  it.effect(
    "ensures the accepted profile through durable Customer synchronization before opening",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const customer = yield* seedCustomer(db);
        const { transport, httpClient } = makePortalTransport();
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforeCustomerCreate = async () => {
          const state = await run(billingState(db));
          const association = state.stripeCustomers[0]!;
          assert.isNull(association.stripeCustomerId);
          const action = readCustomerAction(association)!;
          const key = transport.requests.find((request) => request.path === "/v1/customers")!
            .headers["Idempotency-Key"];
          ok(typeof key === "string");
          assert.deepInclude(action, {
            requestId: key,
            outcome: "unresolved",
            kind: "createCustomer",
            accountId: "acct_local",
            livemode: false,
          });
          assert.deepStrictEqual(customerSyncParameters(action, customer.id), {
            email: customer.email ?? undefined,
            name: customer.name ?? undefined,
            metadata: {
              organization: "local",
              synza_customer_id: customer.id,
              synza_customer_request_id: key,
            },
          });
        };
        transport.beforePortal = async () => {
          const state = await run(billingState(db));
          assert.lengthOf(state.stripeCustomers, 1);
          assert.include(state.stripeCustomers[0], {
            customerId: customer.id,
            stripeCustomerId: "cus_portal",
            syncedEmail: customer.email,
            syncedName: customer.name,
          });
          assert.deepStrictEqual(state.stripeCustomers[0]!.syncedMetadata, {
            organization: "local",
          });
          assert.isUndefined(readCustomerAction(state.stripeCustomers[0]!));
          assert.isNotNull(state.stripeCustomers[0]!.profileSyncedAt);
        };
        const callbacks: unknown[] = [];
        const billing = yield* startStripeBilling({
          ...portalOptions,
          db,
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
          on: {
            "*": (event) => {
              callbacks.push(event);
            },
          },
        });
        const before = yield* billingState(db);
        assert.deepStrictEqual(yield* billing.effects.customerPortal({ customerId, returnUrl }), {
          url: portalUrl,
        });
        const after = yield* billingState(db);
        assert.deepStrictEqual({ ...after, stripeCustomers: before.stripeCustomers }, before);
        assert.deepStrictEqual(
          transport.requests
            .filter((request) => request.method === "POST")
            .map((request) => request.path),
          ["/v1/customers", portalRoute],
        );
        assert.isEmpty(callbacks);
      }),
  );

  // @lat: [[provider#Customer synchronization]]
  it.effect.each(["stopped", "verifiedWithoutStop", "metadataWithoutStop"] as const)(
    "requires stopped synchronization before retiring %s evidence",
    (scenario) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const customer = yield* seedCustomer(db);
        let rejectedCheckpoint = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, updateOptions) {
                  yield* tx.update(table, id, data, updateOptions);
                  if (!Object.is(table, app.synza_stripe_customer) || rejectedCheckpoint) return;
                  const rows = yield* tx.all(
                    app.synza_stripe_customer.where({ customerId: customer.id }),
                  );
                  if (rows[0]?.stripeCustomerId === "cus_portal") {
                    rejectedCheckpoint = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Injected association checkpoint failure."),
                    });
                  }
                }),
              }),
            ),
        };
        const { transport, httpClient } = makePortalTransport();
        const billing = yield* startStripeBilling({
          ...portalOptions,
          db: failing,
          stripeConfig: { httpClient },
        });
        const before = yield* billingState(db);
        const error = yield* Effect.flip(billing.effects.customerPortal({ customerId, returnUrl }));
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.isTrue(rejectedCheckpoint);
        const interrupted = yield* billingState(db);
        assert.lengthOf(interrupted.stripeCustomers, 1);
        assert.isNull(interrupted.stripeCustomers[0]!.stripeCustomerId);
        const action = readCustomerAction(interrupted.stripeCustomers[0]!)!;
        const key = transport.requests.find((request) => request.path === "/v1/customers")!.headers[
          "Idempotency-Key"
        ];
        ok(typeof key === "string");
        assert.deepInclude(action, {
          requestId: key,
          outcome: "verifiedResult",
          resultId: "cus_portal",
        });
        assert.instanceOf(action.senderFinishedAt, Date);
        assert.isEmpty(transport.requests.filter((request) => request.path === portalRoute));
        assert.deepStrictEqual({ ...interrupted, stripeCustomers: before.stripeCustomers }, before);

        // @lat: [[stripeSchema#Stripe tables#Retained request context]]
        assert.notProperty(interrupted.stripeCustomers[0]!, "retainedRequests");
        if (scenario !== "stopped") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_customer, interrupted.stripeCustomers[0]!.id, {
              pendingSenderFinishedAt: null,
              ...(scenario === "metadataWithoutStop"
                ? { pendingOutcome: "unresolved", pendingResultId: null }
                : {}),
            }),
          );
          const beforeRecovery = yield* billingState(db);
          const failure = yield* Effect.flip(
            billing.effects.customerPortal({ customerId, returnUrl }),
          );
          assert.strictEqual(failure.code, "OUTCOME_UNKNOWN");
          assert.deepStrictEqual(yield* billingState(db), beforeRecovery);
          assert.isEmpty(transport.requests.filter((request) => request.path === portalRoute));
          return;
        }
        assert.deepStrictEqual(yield* billing.effects.customerPortal({ customerId, returnUrl }), {
          url: portalUrl,
        });
        const after = yield* billingState(db);
        assert.include(after.stripeCustomers[0], {
          customerId: customer.id,
          stripeCustomerId: "cus_portal",
        });
        assert.isUndefined(readCustomerAction(after.stripeCustomers[0]!));
        assert.lengthOf(
          transport.requests.filter(
            (request) => request.path === "/v1/customers" && request.method === "POST",
          ),
          1,
        );
        const sessions = transport.requests.filter((request) => request.path === portalRoute);
        assert.lengthOf(sessions, 1);
        assert.strictEqual(new URLSearchParams(sessions[0]!.body).get("customer"), "cus_portal");
        assert.deepStrictEqual({ ...after, stripeCustomers: before.stripeCustomers }, before);
      }),
  );

  it.effect("rejects invalid input and absent Customers before writes or provider requests", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      yield* seedCustomer(db);
      const { transport, httpClient } = makePortalTransport();
      const billing = yield* startStripeBilling({
        ...portalOptions,
        db,
        stripeConfig: { httpClient, maxNetworkRetries: 0 },
      });
      const before = yield* billingState(db);
      const requestsBefore = transport.requests.length;
      for (const input of [
        { customerId, returnUrl: "" },
        { customerId, returnUrl: "/billing" },
        { customerId, returnUrl: "//unapproved.test/billing" },
        { customerId, returnUrl: "https://user:secret@example.test/billing" },
        { customerId: "", returnUrl },
        { customerId: "\ud800", returnUrl },
        { customerId: "bad\u0000id", returnUrl },
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(billing.effects.customerPortal(input))).code,
          "INVALID_INPUT",
        );
      }
      assert.strictEqual(
        (yield* Effect.flip(
          billing.effects.customerPortal({
            customerId,
            returnUrl: "https://unapproved.test/billing",
          }),
        )).code,
        "FORBIDDEN",
      );
      // The runtime boundary must also reject callers without the required destination.
      // @ts-expect-error A JavaScript caller can omit returnUrl.
      const omitted = billing.effects.customerPortal({ customerId });
      assert.strictEqual((yield* Effect.flip(omitted)).code, "INVALID_INPUT");
      assert.strictEqual(
        (yield* Effect.flip(
          billing.effects.customerPortal({
            customerId: "missing",
            returnUrl,
          }),
        )).code,
        "NOT_FOUND",
      );
      assert.strictEqual(transport.requests.length, requestsBefore);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  // @lat: [[billingApi#Billing interaction results]]
  it.effect(
    "reports response loss safely and permits a later explicit invocation with a new key",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const customer = yield* seedCustomer(db);
        const { transport, httpClient } = makePortalTransport();
        transport.losePortalResponses = 4;
        const billing = yield* startStripeBilling({
          ...portalOptions,
          db,
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
        });
        const before = yield* billingState(db);
        const error = yield* Effect.flip(billing.effects.customerPortal({ customerId, returnUrl }));
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.notInclude(error.message, "sk_secret_internal");
        assert.notInclude(error.message, "cus_sensitive");
        const attempts = transport.requests.filter((request) => request.path === portalRoute);
        assert.lengthOf(attempts, 4);
        assert.isString(attempts[0]!.headers["Idempotency-Key"]);
        for (const attempt of attempts) {
          assert.strictEqual(
            attempt.headers["Idempotency-Key"],
            attempts[0]!.headers["Idempotency-Key"],
          );
          assert.strictEqual(attempt.headers["Stripe-Version"], stripeApiVersion);
          assert.strictEqual(attempt.body, attempts[0]!.body);
        }
        const accepted = yield* billingState(db);
        assert.include(accepted.stripeCustomers[0], {
          customerId: customer.id,
          stripeCustomerId: "cus_portal",
        });
        assert.deepStrictEqual({ ...accepted, stripeCustomers: before.stripeCustomers }, before);
        assert.deepStrictEqual(yield* billing.effects.customerPortal({ customerId, returnUrl }), {
          url: portalUrl,
        });
        const sessions = transport.requests.filter((request) => request.path === portalRoute);
        assert.lengthOf(sessions, 5);
        assert.isString(sessions[4]!.headers["Idempotency-Key"]);
        assert.notStrictEqual(
          sessions[0]!.headers["Idempotency-Key"],
          sessions[4]!.headers["Idempotency-Key"],
        );
        assert.lengthOf(
          transport.requests.filter((request) => request.path === "/v1/customers"),
          1,
        );
        assert.deepStrictEqual(yield* billingState(db), accepted);
      }),
    { timeout: 15000 },
  );

  it.effect("keeps one session request key across SDK transport retries", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* seedCustomer(db);
      yield* associateCustomer(db, customer.id);
      const { transport, httpClient } = makePortalTransport();
      transport.losePortalResponses = 1;
      const billing = yield* startStripeBilling({
        ...portalOptions,
        db,
        stripeConfig: { httpClient, maxNetworkRetries: 1 },
      });
      const before = yield* billingState(db);
      assert.deepStrictEqual(yield* billing.effects.customerPortal({ customerId, returnUrl }), {
        url: portalUrl,
      });
      const sessions = transport.requests.filter((request) => request.path === portalRoute);
      assert.lengthOf(sessions, 2);
      assert.isString(sessions[0]!.headers["Idempotency-Key"]);
      assert.strictEqual(
        sessions[0]!.headers["Idempotency-Key"],
        sessions[1]!.headers["Idempotency-Key"],
      );
      assert.strictEqual(sessions[0]!.headers["Stripe-Version"], stripeApiVersion);
      assert.strictEqual(sessions[1]!.headers["Stripe-Version"], stripeApiVersion);
      assert.strictEqual(sessions[0]!.body, sessions[1]!.body);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("rejects mismatched or unusable session responses without billing effects", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* seedCustomer(db);
      yield* associateCustomer(db, customer.id);
      const { transport, httpClient } = makePortalTransport();
      const billing = yield* startStripeBilling({
        ...portalOptions,
        db,
        stripeConfig: { httpClient },
      });
      const before = yield* billingState(db);
      for (const response of [
        { customer: "cus_unrelated" },
        { return_url: "https://unapproved.test" },
        { livemode: true },
        { url: "http://billing.stripe.com/unsafe" },
        { url: "https://user:secret@billing.stripe.com/unsafe" },
        { object: "unrelated" },
      ]) {
        transport.portalResponse = response;
        const error = yield* Effect.flip(billing.effects.customerPortal({ customerId, returnUrl }));
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      }
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("reports a confirmed provider rejection without exposing provider details", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* seedCustomer(db);
      yield* associateCustomer(db, customer.id);
      const { transport, httpClient } = makePortalTransport();
      transport.portalStatus = 400;
      transport.portalResponse = {
        error: {
          type: "invalid_request_error",
          message: "sk_secret_internal merchant configuration",
        },
      };
      const billing = yield* startStripeBilling({
        ...portalOptions,
        db,
        stripeConfig: { httpClient },
      });
      const before = yield* billingState(db);
      const error = yield* Effect.flip(billing.effects.customerPortal({ customerId, returnUrl }));
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.notInclude(error.message, "sk_secret_internal");
      assert.lengthOf(
        transport.requests.filter((request) => request.path === portalRoute),
        1,
      );
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect(
    "does not send another SDK attempt after the original retry cutoff",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const customer = yield* seedCustomer(db);
        yield* associateCustomer(db, customer.id);
        const { transport, httpClient } = makePortalTransport();
        transport.losePortalResponses = 1;
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforePortal = () => run(TestClock.adjust("24 hours"));
        const billing = yield* startStripeBilling({
          ...portalOptions,
          db,
          stripeConfig: { httpClient },
        });
        const before = yield* billingState(db);
        const error = yield* Effect.flip(billing.effects.customerPortal({ customerId, returnUrl }));
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.lengthOf(
          transport.requests.filter((request) => request.path === portalRoute),
          1,
        );
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
    15000,
  );

  // @lat: [[openCustomerPortal]]
  it.effect.each([
    "beforeRequest",
    "duringAssociation",
    "afterAssociation",
    "afterAdmission",
  ] as const)("orders portal admission against removal accepted %s", (when) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* seedCustomer(db);
      const { transport, httpClient } = makePortalTransport();
      const remove = db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, customer.id, { removalId: crypto.randomUUID() }),
      );
      let removedAfterAssociation = false;
      const executionDb: JazzDb =
        when === "afterAssociation"
          ? {
              ...db,
              serializableTransaction: (body) =>
                db.serializableTransaction(body).pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      const associations = yield* db.all(
                        app.synza_stripe_customer.where({ customerId: customer.id }),
                      );
                      if (!removedAfterAssociation && associations[0]?.stripeCustomerId) {
                        removedAfterAssociation = true;
                        yield* remove;
                      }
                    }),
                  ),
                ),
            }
          : db;
      if (when === "beforeRequest") yield* remove;
      else if (when !== "afterAssociation") {
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        if (when === "duringAssociation") transport.beforeCustomerCreate = () => run(remove);
        else {
          yield* associateCustomer(db, customer.id);
          transport.beforePortal = () => run(remove);
        }
      }
      const billing = yield* startStripeBilling({
        ...portalOptions,
        db: executionDb,
        stripeConfig: { httpClient, maxNetworkRetries: 0 },
      });
      const before = yield* billingState(db);
      const result = yield* Effect.result(
        billing.effects.customerPortal({ customerId, returnUrl }),
      );
      const sessions = transport.requests.filter((request) => request.path === portalRoute);
      if (when === "afterAdmission") {
        assert.strictEqual(result._tag, "Success");
        if (result._tag === "Success") assert.deepStrictEqual(result.success, { url: portalUrl });
        assert.lengthOf(sessions, 1);
      } else {
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.code, "CONFLICT");
        assert.isEmpty(sessions);
      }
      const after = yield* billingState(db);
      assert.isNotNull(after.customers[0]!.removalId);
      if (when === "afterAssociation") {
        assert.isTrue(removedAfterAssociation);
        assert.strictEqual(after.stripeCustomers[0]!.stripeCustomerId, "cus_portal");
      }
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      if (when === "beforeRequest") assert.deepStrictEqual(after, before);
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("closes portal admission on both surfaces while preserving borrowed storage", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* seedCustomer(db);
      yield* associateCustomer(db, customer.id);
      const { transport, httpClient } = makePortalTransport();
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      const billing = yield* startStripeBilling({
        ...portalOptions,
        db,
        stripeConfig: { httpClient, maxNetworkRetries: 0 },
      }).pipe(Scope.provide(scope));
      yield* Scope.close(scope, Exit.void);
      const before = yield* billingState(db);
      const requestsBefore = transport.requests.length;
      assert.strictEqual(
        (yield* Effect.flip(
          billing.effects.customerPortal({
            customerId,
            returnUrl,
          }),
        )).code,
        "SERVICE_UNAVAILABLE",
      );
      yield* Effect.promise(() =>
        rejects(() => billing.promise.customerPortal({ customerId, returnUrl }), {
          code: "SERVICE_UNAVAILABLE",
        }),
      );
      assert.strictEqual(transport.requests.length, requestsBefore);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );
});
