import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { consumeCheckoutCompleted } from "#checkout/consumeCompletedNotification.ts";
import { readCustomerAction } from "#customer/customer.storage.ts";
import {
  deleteStripeOwnedRecords,
  prepareStripeCustomerRemoval,
} from "#customer/removeStripeCustomer.command.ts";
import { synchronizeCustomer } from "#customer/syncStripeCustomer.command.ts";
import { clearPurchaseAction } from "#subscription/purchase.storage.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import {
  billingState,
  openWebhookStore,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import {
  makeCheckoutCompletedTransport,
  seedCheckoutCompleted,
} from "../fixtures/checkoutCompleted.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

// @lat: [[stripeExecution#Customer removal coordination]]
// Real Jazz storage and an SDK HTTP double; no live provider evidence.
describe("Customer DELETE admission", () => {
  it.effect("allows removal after a stopped, rejected Customer sync", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const customer = yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const row = yield* tx.insert(app.synza_customers, {
            customerId: "rejected-sync",
            email: "rejected@example.test",
            billingSequence: 0n,
          });
          yield* tx.insert(app.synza_stripe_customer, {
            customerId: row.id,
            stripeCustomerId: "cus_rejected",
            ownedMetadataKeys: ["accepted"],
            accountId: "acct_local",
            livemode: false,
          });
          return row;
        }),
      );
      let deleted = false;
      const mutations: string[] = [];
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "rejected-customer-sync",
        makeRequest: async (_host, _port, path, method) => {
          const url = new URL(path, "https://stripe.invalid");
          let data: unknown;
          let status = 200;
          if (method !== "GET") mutations.push(`${method} ${url.pathname}`);
          if (url.pathname === "/v1/account") data = { id: "acct_local" };
          else if (url.pathname === "/v1/balance") data = { livemode: false };
          else if (url.pathname === "/v1/customers/cus_rejected") {
            if (method === "POST") {
              status = 400;
              data = {
                error: {
                  type: "invalid_request_error",
                  code: "parameter_invalid_empty",
                  message: "Rejected profile.",
                },
              };
            } else {
              if (method === "DELETE") deleted = true;
              data = {
                id: "cus_rejected",
                livemode: false,
                email: "accepted@example.test",
                ...(deleted ? { deleted: true } : {}),
              };
            }
          } else if (["/v1/checkout/sessions", "/v1/subscription_schedules"].includes(url.pathname))
            data = { object: "list", data: [], has_more: false };
          else throw new Error(`Unexpected request: ${method} ${path}`);
          return {
            getStatusCode: () => status,
            getHeaders: () => ({}),
            getRawResponse: () => data,
            toJSON: async () => data,
            toStream: () => {
              throw new Error("Unexpected stream.");
            },
          };
        },
      };
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient, maxNetworkRetries: 0 },
      };
      const sync = yield* Effect.result(synchronizeCustomer(options, customer.id));
      assert.strictEqual(sync._tag, "Failure");
      if (sync._tag === "Failure") assert.strictEqual(sync.failure.code, "INVALID_INPUT");
      const before = (yield* billingState(db)).stripeCustomers[0]!;
      const original = readCustomerAction(before)!;
      assert.strictEqual(original.phase, "syncCustomer");
      assert.isTrue(original.senderStopped);
      const removalId = crypto.randomUUID();
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, customer.id, { removalId }),
      );
      const accept = yield* prepareStripeCustomerRemoval(options, customer.id, removalId);
      yield* db.serializableTransaction(accept);
      const after = (yield* billingState(db)).stripeCustomers[0]!;
      assert.strictEqual(after.stripeCustomerId, before.stripeCustomerId);
      assert.deepStrictEqual(after.ownedMetadataKeys, before.ownedMetadataKeys);
      assert.isTrue(deleted);
      assert.deepStrictEqual(mutations, [
        "POST /v1/customers/cus_rejected",
        "DELETE /v1/customers/cus_rejected",
      ]);
      assert.strictEqual(after.pendingPhase, "deleteVerified");
      assert.notStrictEqual(after.pendingRequestId, original.requestId);
    }),
  );

  it.effect.each(["unpublished", "missing term", "changed logical Plan"] as const)(
    "closes a never-sent Checkout despite %s",
    (corruption) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCheckoutCompleted(db);
        const removalId = crypto.randomUUID();
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            yield* updateStripePurchase(tx, seed.operationId, {
              ...clearPurchaseAction,
            });
            yield* tx.update(
              app.synza_products,
              seed.planVersionId,
              corruption === "changed logical Plan"
                ? { planId: "unrelated" }
                : corruption === "unpublished"
                  ? { publishedAt: null }
                  : { amountMinor: null },
            );
          }),
        );
        const transport = makeCheckoutCompletedTransport(seed);
        transport.removal = true;
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "never-sent-checkout",
          makeRequest: async (...args) => {
            if (new URL(args[2], "https://stripe.invalid").pathname === "/v1/checkout/sessions") {
              const data = { object: "list", data: [], has_more: false };
              return {
                getStatusCode: () => 200,
                getHeaders: () => ({}),
                getRawResponse: () => data,
                toJSON: async () => data,
                toStream: () => {
                  throw new Error("Unexpected stream.");
                },
              };
            }
            return transport.httpClient.makeRequest(...args);
          },
        };
        const accept = yield* prepareStripeCustomerRemoval(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient, maxNetworkRetries: 0 },
          },
          seed.customerRowId,
          removalId,
        );
        yield* db.serializableTransaction(accept);
        const operation = (yield* billingState(db)).stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        assert.strictEqual(operation.outcome, "closedWithoutActivation");
        assert.strictEqual(operation.terminalReason, "REMOVAL_BEFORE_CHECKOUT");
        assert.isFalse(transport.requests.some((request) => request.method === "POST"));
      }),
  );

  it.effect("closes resources from every discovery page before Customer DELETE", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const removalId = crypto.randomUUID();
      const customerId = yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const customer = yield* tx.insert(app.synza_customers, {
            customerId: "complete-pagination",
            billingSequence: 0n,
            removalId,
          });
          yield* tx.insert(app.synza_stripe_customer, {
            customerId: customer.id,
            stripeCustomerId: "cus_pages",
            accountId: "acct_local",
            livemode: false,
          });
          return customer.id;
        }),
      );
      const checkoutIds = ["cs_page_first", "cs_page_cursor", "cs_page_last"];
      const scheduleIds = ["sub_sched_page_first", "sub_sched_page_last"];
      const expired = new Set<string>();
      const canceled = new Set<string>();
      const pages: Array<[string, string | null]> = [];
      const mutations: Array<[string, string]> = [];
      let deleted = false;
      const owner = { customer: "cus_pages", livemode: false };
      const checkout = (id: string) => ({
        ...owner,
        id,
        status: expired.has(id) ? "expired" : "open",
      });
      const schedule = (id: string) => ({
        ...owner,
        id,
        status: canceled.has(id) ? "canceled" : "active",
      });
      const expectedPages = [
        ["/v1/checkout/sessions", null],
        ["/v1/checkout/sessions", checkoutIds[1]],
        ["/v1/subscription_schedules", null],
        ["/v1/subscription_schedules", scheduleIds[0]],
      ];
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "complete-pagination",
        makeRequest: async (_host, _port, path, method, _headers, body) => {
          const url = new URL(path, "https://stripe.invalid");
          if (method !== "GET") mutations.push([method, url.pathname]);
          let data: unknown;
          if (url.pathname === "/v1/account") data = { id: "acct_local" };
          else if (url.pathname === "/v1/balance") data = { livemode: false };
          else if (url.pathname === "/v1/customers/cus_pages") {
            if (method === "DELETE") {
              assert.deepStrictEqual([...expired].sort(), [...checkoutIds].sort());
              assert.deepStrictEqual([...canceled].sort(), [...scheduleIds].sort());
              assert.deepStrictEqual(pages, expectedPages);
              deleted = true;
            }
            data = { id: "cus_pages", livemode: false, ...(deleted ? { deleted: true } : {}) };
          } else if (
            url.pathname === "/v1/checkout/sessions" ||
            url.pathname === "/v1/subscription_schedules"
          ) {
            assert.strictEqual(method, "GET");
            assert.strictEqual(url.searchParams.get("customer"), "cus_pages");
            assert.strictEqual(url.searchParams.get("limit"), "100");
            const cursor = url.searchParams.get("starting_after");
            pages.push([url.pathname, cursor]);
            if (url.pathname === "/v1/checkout/sessions") {
              assert.isTrue(cursor === null || cursor === checkoutIds[1]);
              data = {
                object: "list",
                data: (cursor === null ? checkoutIds.slice(0, 2) : checkoutIds.slice(2)).map(
                  checkout,
                ),
                has_more: cursor === null,
              };
            } else {
              assert.isTrue(cursor === null || cursor === scheduleIds[0]);
              data = {
                object: "list",
                data: [schedule(cursor === null ? scheduleIds[0]! : scheduleIds[1]!)],
                has_more: cursor === null,
              };
            }
          } else {
            const checkoutId = checkoutIds.find(
              (id) =>
                url.pathname === `/v1/checkout/sessions/${id}` ||
                url.pathname === `/v1/checkout/sessions/${id}/expire`,
            );
            const scheduleId = scheduleIds.find(
              (id) =>
                url.pathname === `/v1/subscription_schedules/${id}` ||
                url.pathname === `/v1/subscription_schedules/${id}/cancel`,
            );
            if (checkoutId) {
              if (method === "POST") {
                assert.strictEqual(url.pathname, `/v1/checkout/sessions/${checkoutId}/expire`);
                expired.add(checkoutId);
              }
              data = checkout(checkoutId);
            } else if (scheduleId) {
              if (method === "POST") {
                assert.strictEqual(url.pathname, `/v1/subscription_schedules/${scheduleId}/cancel`);
                assert.deepStrictEqual(Object.fromEntries(new URLSearchParams(body)), {
                  invoice_now: "false",
                  prorate: "false",
                });
                canceled.add(scheduleId);
              }
              data = schedule(scheduleId);
            } else throw new Error(`Unexpected request: ${method} ${path}`);
          }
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
      const accept = yield* prepareStripeCustomerRemoval(
        {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
        },
        customerId,
        removalId,
      );
      yield* db.serializableTransaction(accept);
      assert.isTrue(deleted);
      assert.deepStrictEqual(pages, expectedPages);
      assert.deepStrictEqual(mutations, [
        ...[...checkoutIds].sort().map((id) => ["POST", `/v1/checkout/sessions/${id}/expire`]),
        ...[...scheduleIds].sort().map((id) => ["POST", `/v1/subscription_schedules/${id}/cancel`]),
        ["DELETE", "/v1/customers/cus_pages"],
      ]);
      const action = readCustomerAction((yield* billingState(db)).stripeCustomers[0]!)!;
      assert.strictEqual(action.phase, "deleteVerified");
      assert.strictEqual(action.targetId, "cus_pages");
    }),
  );

  const cleanupCases = [
    { corruption: "unpublished", removalResult: "Success" },
    { corruption: "missing term", removalResult: "Success" },
    { corruption: "changed logical Plan", removalResult: "Success" },
    { corruption: "changed Session terms", removalResult: "Success" },
    { corruption: "wrong Customer", removalResult: "Failure" },
    { corruption: "wrong version", removalResult: "Failure" },
    { corruption: "wrong scope", removalResult: "Failure" },
  ] as const;
  const prepareCleanup = Effect.fnUntraced(function* (
    corruption: (typeof cleanupCases)[number]["corruption"],
    removing: boolean,
  ) {
    const db = yield* openWebhookStore();
    const seed = yield* seedCheckoutCompleted(db);
    const removalId = crypto.randomUUID();
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        if (removing) yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
        yield* updateStripePurchase(tx, seed.operationId, {
          checkoutSessionId: seed.checkoutSessionId,
          subscriptionId: seed.subscriptionId,
        });
        if (corruption === "wrong scope") {
          const [association] = yield* tx.all(
            app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
          );
          yield* tx.update(app.synza_stripe_customer, association!.id, { accountId: "acct_other" });
        }
        if (
          corruption === "unpublished" ||
          corruption === "missing term" ||
          corruption === "changed logical Plan"
        )
          yield* tx.update(
            app.synza_products,
            seed.planVersionId,
            corruption === "changed logical Plan"
              ? { planId: "unrelated" }
              : corruption === "unpublished"
                ? { publishedAt: null }
                : { amountMinor: null },
          );
      }),
    );
    const before = yield* billingState(db);
    const transport = makeCheckoutCompletedTransport(seed);
    transport.removal = true;
    if (corruption === "changed Session terms") {
      transport.session.currency = "eur";
      transport.session.success_url = "https://unrelated.test";
      transport.session.payment_method_types = ["sepa_debit"];
    } else if (corruption === "wrong Customer") {
      transport.session.customer = "cus_other";
    } else if (corruption === "wrong version") {
      transport.session.metadata.synza_plan_version_id = crypto.randomUUID();
    }
    const options = {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
    };
    return { db, seed, removalId, before, transport, options };
  });

  it.effect.each(cleanupCases)(
    "command cleanup separates ownership from $corruption",
    ({ corruption, removalResult }) =>
      Effect.gen(function* () {
        const { db, seed, removalId, before, transport, options } = yield* prepareCleanup(
          corruption,
          true,
        );
        const result = yield* Effect.result(
          prepareStripeCustomerRemoval(options, seed.customerRowId, removalId).pipe(
            Effect.flatMap((accept) => db.serializableTransaction(accept)),
          ),
        );
        assert.strictEqual(
          result._tag,
          removalResult,
          result._tag === "Failure" ? result.failure.message : undefined,
        );
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(
          transport.requests
            .filter((request) => request.method !== "GET")
            .map((request) => [request.method, request.path]),
          removalResult === "Success" ? [["DELETE", `/v1/customers/${seed.stripeCustomerId}`]] : [],
        );
      }),
  );

  for (const { surface, removing } of [
    { surface: "notification", removing: true },
    { surface: "active notification", removing: false },
  ]) {
    it.effect.each(cleanupCases)(
      `${surface} cleanup separates ownership from $corruption`,
      ({ corruption, removalResult }) =>
        Effect.gen(function* () {
          const { db, seed, before, transport, options } = yield* prepareCleanup(
            corruption,
            removing,
          );
          const result = yield* Effect.result(
            Effect.gen(function* () {
              const receipt = yield* receiveWebhookEvent(options, seed.input);
              const claim = (yield* claimWebhookEvent(options, receipt))!;
              yield* consumeCheckoutCompleted(options, claim);
            }),
          );
          const expectedResult = removing ? removalResult : "Failure";
          assert.strictEqual(result._tag, expectedResult);
          const after = yield* billingState(db);
          assert.deepStrictEqual(after.subscriptions, before.subscriptions);
          assert.deepStrictEqual(after.entitlements, before.entitlements);
          assert.deepStrictEqual(
            transport.requests
              .filter((request) => request.method !== "GET")
              .map((request) => [request.method, request.path]),
            expectedResult === "Success"
              ? [["DELETE", `/v1/customers/${seed.stripeCustomerId}`]]
              : [],
          );
        }),
    );
  }

  it.effect("handles marker loss with wrongSession creation proof", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCheckoutCompleted(db);
      const removalId = crypto.randomUUID();
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
          yield* updateStripePurchase(tx, seed.operationId, {
            checkoutSessionId: seed.checkoutSessionId,
            subscriptionId: seed.subscriptionId,
          });
        }),
      );
      const before = yield* billingState(db);
      const transport = makeCheckoutCompletedTransport(seed);
      transport.removal = true;
      transport.session.metadata.synza_request_id = crypto.randomUUID();
      const result = yield* Effect.result(
        prepareStripeCustomerRemoval(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
          },
          seed.customerRowId,
          removalId,
        ),
      );
      assert.strictEqual(result._tag, "Failure");
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(
        transport.requests
          .filter((request) => request.method !== "GET")
          .map((request) => [request.method, request.path]),
        [],
      );
    }),
  );

  for (const mode of [
    "changedRemoval",
    "changedScope",
    "changedCustomer",
    "overlapping",
    "missingVersionAfterAdmission",
    "missingVersionAfterDeletion",
    "freeSourceAfterDeletion",
  ] as const) {
    it.effect(`uses the retained DELETE barrier for ${mode}`, () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const removalId = crypto.randomUUID();
        const customerId = yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const customer = yield* tx.insert(app.synza_customers, {
              customerId: `barrier-${mode}`,
              billingSequence: 0n,
              removalId,
            });
            yield* tx.insert(app.synza_stripe_customer, {
              customerId: customer.id,
              stripeCustomerId: "cus_barrier",
              accountId: "acct_local",
              livemode: false,
            });
            return customer.id;
          }),
        );
        const seed =
          mode === "missingVersionAfterAdmission" ||
          mode === "missingVersionAfterDeletion" ||
          mode === "freeSourceAfterDeletion"
            ? yield* seedCheckoutCompleted(db)
            : undefined;
        if (seed)
          yield* db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              yield* tx.update(app.synza_purchases, seed.operationId, { customerId });
              yield* updateStripePurchase(tx, seed.operationId, clearPurchaseAction);
              if (mode === "freeSourceAfterDeletion") {
                const source = yield* tx.insert(app.synza_subscriptions, {
                  customerId,
                  planVersionId: seed.history.freeVersionId,
                  phase: "assigned",
                  effectiveAt: new Date(0),
                  activationSequence: 1n,
                });
                yield* tx.update(app.synza_customers, customerId, { billingSequence: 1n });
                yield* tx.update(app.synza_purchases, seed.operationId, {
                  sourceAssignmentId: source.id,
                });
              }
            }),
          );
        let deleted = false;
        let restarted = false;
        let customerReads = 0;
        let overlappingResult: "Success" | "Failure" | undefined;
        let overlappingRequestId: string | undefined;
        let actionBeforeOverlap: string | null | undefined;
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const mutations: string[] = [];
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "delete-barrier",
          makeRequest: async (_host, _port, path, method) => {
            const url = new URL(path, "https://stripe.invalid");
            let data: unknown;
            if (url.pathname === "/v1/account") data = { id: "acct_local" };
            else if (url.pathname === "/v1/balance") data = { livemode: false };
            else if (url.pathname === "/v1/customers/cus_barrier") {
              if (mode === "overlapping" && method === "GET" && ++customerReads === 2) {
                actionBeforeOverlap = (await run(billingState(db))).stripeCustomers[0]!
                  .pendingRequestId;
                const result = await run(
                  Effect.result(prepareStripeCustomerRemoval(options, customerId, removalId)),
                );
                overlappingResult = result._tag;
                overlappingRequestId = readCustomerAction(
                  (await run(billingState(db))).stripeCustomers[0]!,
                )?.requestId;
              }
              if (method === "DELETE") {
                mutations.push(method);
                if (mode === "missingVersionAfterAdmission" && !restarted)
                  throw new Error("DELETE did not reach Stripe.");
                deleted = true;
              }
              data = { id: "cus_barrier", livemode: false, ...(deleted ? { deleted: true } : {}) };
            } else if (
              !restarted &&
              ["/v1/checkout/sessions", "/v1/subscription_schedules"].includes(url.pathname)
            ) {
              data = { object: "list", data: [], has_more: false };
            } else throw new Error(`No discovery or Subscription GET is available: ${path}`);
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
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
        };
        const first = yield* Effect.result(
          prepareStripeCustomerRemoval(options, customerId, removalId),
        );
        const retryDelete = mode === "missingVersionAfterAdmission";
        assert.strictEqual(first._tag, retryDelete ? "Failure" : "Success");
        const original = readCustomerAction(
          (yield* billingState(db)).stripeCustomers.find((row) => row.customerId === customerId)!,
        )!;
        assert.strictEqual(original.phase, retryDelete ? "deleteRequested" : "deleteVerified");
        assert.isString(original.requestId);
        if (mode === "overlapping") {
          assert.isNull(actionBeforeOverlap);
          assert.strictEqual(overlappingResult, "Success");
          assert.strictEqual(overlappingRequestId, original.requestId);
          assert.deepStrictEqual(mutations, ["DELETE"]);
        }
        const originalAttempts = mutations.length;
        const beforeReentry = yield* billingState(db);
        if (seed) {
          const purchase = beforeReentry.purchases.find((row) => row.id === seed.operationId)!;
            assert.strictEqual(purchase.outcome, "unresolved");
            assert.isNull(purchase.terminalReason);
            assert.strictEqual(
              beforeReentry.stripePurchaseExtensions.find((row) => row.purchaseId === seed.operationId)!.clearancePhase,
              "removalBeforeCheckout",
            );
        }
        const extension = seed
          ? beforeReentry.stripePurchaseExtensions.find(
              (row) => row.purchaseId === seed.operationId,
            )!
          : undefined;
        if (seed) {
          yield* db.serializableTransaction((tx) =>
            tx.delete(app.synza_products, seed.planVersionId),
          );
          const association = beforeReentry.stripeCustomers.find(
            (row) => row.customerId === customerId,
          )!;
          for (const change of ["removal", "account", "livemode"] as const) {
            yield* db.serializableTransaction((tx) =>
              change === "removal"
                ? tx.update(app.synza_customers, customerId, { removalId: crypto.randomUUID() })
                : tx.update(
                    app.synza_stripe_customer,
                    association.id,
                    change === "account" ? { accountId: "acct_other" } : { livemode: true },
                  ),
            );
            const rejected = yield* Effect.result(
              prepareStripeCustomerRemoval(options, customerId, removalId),
            );
            assert.strictEqual(rejected._tag, "Failure");
            assert.strictEqual(mutations.length, originalAttempts);
            yield* db.serializableTransaction((tx) =>
              Effect.gen(function* () {
                yield* tx.update(app.synza_customers, customerId, { removalId });
                yield* tx.update(app.synza_stripe_customer, association.id, {
                  accountId: association.accountId,
                  livemode: association.livemode,
                  stripeCustomerId: association.stripeCustomerId,
                });
              }),
            );
          }
        }
        restarted = true;
        const accept = yield* prepareStripeCustomerRemoval(options, customerId, removalId);
        const recoveredState = yield* billingState(db);
        const recovered = readCustomerAction(
          recoveredState.stripeCustomers.find((row) => row.customerId === customerId)!,
        )!;
        assert.strictEqual(recovered.requestId, original.requestId);
        assert.strictEqual(recovered.phase, "deleteVerified");
        assert.strictEqual(recovered.targetId, "cus_barrier");
        assert.strictEqual(recovered.accountId, "acct_local");
        assert.isFalse(recovered.livemode);
        assert.strictEqual(
          recoveredState.customers.find((row) => row.id === customerId)!.removalId,
          removalId,
        );
        assert.isTrue(mutations.every((method) => method === "DELETE"));
        assert.strictEqual(mutations.length, originalAttempts + (retryDelete ? 1 : 0));
        if (mode === "changedRemoval") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_customers, customerId, {
              removalId: crypto.randomUUID(),
            }),
          );
        } else if (mode === "changedScope") {
          const association = (yield* billingState(db)).stripeCustomers[0]!;
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_customer, association.id, {
              accountId: "acct_other",
            }),
          );
        } else if (mode === "changedCustomer") {
          const association = (yield* billingState(db)).stripeCustomers[0]!;
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_customer, association.id, {
              stripeCustomerId: "cus_changed",
            }),
          );
        }
        const accepted = yield* Effect.result(
          db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              yield* accept(tx);
              if (seed) {
                const [purchase] = yield* tx.all(
                  app.synza_purchases.where({ id: seed.operationId }),
                );
                assert.strictEqual(purchase!.outcome, "closedWithoutActivation");
                assert.strictEqual(purchase!.terminalReason, "REMOVAL_BEFORE_CHECKOUT");
              }
              yield* deleteStripeOwnedRecords(tx, app, customerId, removalId);
            }),
          ),
        );
        assert.strictEqual(
          accepted._tag,
          mode === "changedRemoval" || mode === "changedScope" || mode === "changedCustomer"
            ? "Failure"
            : "Success",
        );
        if (accepted._tag === "Success") {
          const final = yield* billingState(db);
          assert.isFalse(final.stripeCustomers.some((row) => row.customerId === customerId));
          if (seed)
            assert.isFalse(final.stripePurchaseExtensions.some((row) => row.id === extension!.id));
          assert.deepStrictEqual(
            final.stripePurchaseExtensions,
            beforeReentry.stripePurchaseExtensions.filter((row) => row.id !== extension?.id),
          );
          assert.strictEqual(
            final.customers.find((row) => row.id === customerId)!.removalId,
            removalId,
          );
        }
      }),
    );
  }

  it.effect("does not admit DELETE after a partial pagination failure", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const removalId = crypto.randomUUID();
      const customerId = yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const customer = yield* tx.insert(app.synza_customers, {
            customerId: "partial-discovery",
            billingSequence: 0n,
            removalId,
          });
          yield* tx.insert(app.synza_stripe_customer, {
            customerId: customer.id,
            stripeCustomerId: "cus_partial",
            accountId: "acct_local",
            livemode: false,
          });
          return customer.id;
        }),
      );
      const mutations: string[] = [];
      let failedPage = false;
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "partial-discovery",
        makeRequest: async (_host, _port, path, method) => {
          const url = new URL(path, "https://stripe.invalid");
          if (method !== "GET") mutations.push(`${method} ${url.pathname}`);
          let data: unknown;
          if (url.pathname === "/v1/account") data = { id: "acct_local" };
          else if (url.pathname === "/v1/balance") data = { livemode: false };
          else if (url.pathname === "/v1/customers/cus_partial")
            data = { id: "cus_partial", livemode: false };
          else if (url.pathname === "/v1/checkout/sessions") {
            if (url.searchParams.has("starting_after")) {
              failedPage = true;
              throw new Error("Lost second discovery page.");
            }
            data = {
              object: "list",
              data: [
                { id: "cs_partial", customer: "cus_partial", livemode: false, status: "open" },
              ],
              has_more: true,
            };
          } else throw new Error(`Unexpected request: ${method} ${path}`);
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
        prepareStripeCustomerRemoval(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient, maxNetworkRetries: 0 },
          },
          customerId,
          removalId,
        ),
      );
      assert.isTrue(failedPage);
      assert.strictEqual(result._tag, "Failure");
      assert.isEmpty(mutations);
      const association = (yield* billingState(db)).stripeCustomers[0]!;
      assert.isNull(association.pendingPhase);
      assert.isNull(association.pendingRequestId);
    }),
  );
});
