import { assert, it } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { catalogProvider } from "#catalog/provider.ts";
import { prepareDelete } from "#customer/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { subscriptionProvider } from "#subscription/preparation.ts";

import { retainCatalog } from "../../../synza/src/catalog/retention.ts";
import { deleteCustomer } from "../../../synza/src/customer/delete.ts";
import { saveCustomer } from "../../../synza/src/customer/save.ts";
import { check, report } from "../../../synza/src/entitlement/usage.ts";
import { prepareStart } from "../../../synza/src/subscription/start.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "day" })],
});
const go = plan({
  id: "go",
  group: "base",
  prices: [
    { amount: 4, interval: "month" },
    { amount: 10, interval: "month", intervalCount: 3 },
  ],
});
const extra = plan({ id: "extra", prices: [{ amount: 5, interval: "year" }] });
const input = { customerId: "org", planId: "go", interval: "month", intervalCount: 3 };
const urls = { successUrl: "/ok", cancelUrl: "/back" };
const policy = { returnUrlBase: "https://app.test", approvedReturnOrigins: ["https://app.test"] };

const setup = Effect.fnUntraced(function* (db: JazzDb) {
  const [, paid] = yield* retainCatalog(db, app, [free, go], "usd");
  const [addon] = yield* retainCatalog(db, app, [extra], "eur");
  const version = Result.getOrThrow(paid).planVersionId;
  yield* saveCustomer(db, app, [free], "usd", { id: "org" });
  const [owner] = yield* db.all(app.synza_customer);
  yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_customer, {
        customerId: owner.id,
        stripeCustomerId: "cus_org",
      });
      for (const [planVersionId, billingInterval, billingIntervalCount] of [
        [version, "month", 1],
        [version, "month", 3],
        [Result.getOrThrow(addon).planVersionId, "year", 1],
      ] as const) {
        yield* tx.insert(app.synza_stripe_plan, {
          planVersionId,
          billingInterval,
          billingIntervalCount,
          stripeProductId: "prod_" + planVersionId,
          stripePriceId: `price_${billingInterval}_${billingIntervalCount}`,
        });
      }
    }),
  );
  const overrides: { subscription?: object; method?: object } = {};
  const remote = {
    requests: 0,
    card: true,
    conflict: false,
    created: 0,
    overrides,
    payments: new Array<URLSearchParams>(),
  };
  const client = stripeClient((method, path, params) => {
    remote.requests++;
    if (method === "POST" && (path === "/v1/subscriptions" || path === "/v1/checkout/sessions")) {
      remote.payments.push(params);
      return Response.json({}, { status: 400 });
    }
    if (method === "POST" && path === "/v1/customers") {
      remote.created++;
      assert.strictEqual(params.get("metadata[synza_customer_id]"), owner.id);
      return Response.json({
        object: "customer",
        id: "cus_org",
        metadata: { synza_customer_id: owner.id },
      });
    }
    if (method === "DELETE" && path === "/v1/customers/cus_org")
      return Response.json({ object: "customer", id: "cus_org", deleted: true });
    assert.strictEqual(method, "GET");
    if (path === "/v1/customers/cus_org")
      return Response.json({
        object: "customer",
        id: "cus_org",
        invoice_settings: {
          default_payment_method: remote.card
            ? {
                object: "payment_method",
                type: "card",
                customer: "cus_org",
                id: "pm_org",
                ...remote.overrides.method,
              }
            : null,
        },
      });
    assert.strictEqual(path, "/v1/subscriptions");
    assert.strictEqual(params.get("customer"), "cus_org");
    assert.strictEqual(params.get("status"), "all");
    const first = !params.has("starting_after");
    if (!first) assert.strictEqual(params.get("starting_after"), "sub_old");
    return Response.json({
      object: "list",
      has_more: first,
      data: [
        {
          object: "subscription",
          customer: "cus_org",
          currency: "eur",
          id: first ? "sub_old" : "sub_external",
          status: !first && remote.conflict ? "active" : "canceled",
          cancel_at_period_end: true,
          ...remote.overrides.subscription,
        },
      ],
    });
  });
  const start = (
    database: JazzDb,
    request: unknown,
    currency: "usd" | "eur" = "usd",
    plans = [go, extra],
  ) =>
    prepareStart(
      {
        db: database,
        tables: app,
        plans,
        currency,
        provider: {
          catalog: catalogProvider(app, client),
          subscription: subscriptionProvider({ db: database, tables: app, stripe: client }),
        },
        destinations: policy,
      },
      request,
    );
  return { db, remote, start, version, owner, client };
});
const fixture = memoryDatabase({ app, permissions }).pipe(Effect.flatMap(setup));

// @lat: [[boundaries#Failures and diagnostics]]
it.effect.each([
  { subscription: { id: 42 } },
  { subscription: { status: undefined, currency: "usd" } },
  { subscription: { status: "unknown", currency: "usd" } },
  { subscription: { status: "active", currency: undefined } },
  { method: { id: 42 } },
  { method: { type: undefined } },
  { method: { customer: "cus_other" } },
])("rejects malformed preparation evidence: %j", (invalid) =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    remote.overrides = invalid;
    const error = yield* Effect.flip(start(db, { ...input, ...urls }));
    assert.strictEqual(error._tag, "InvalidStripeResponse");
    assert.isEmpty(yield* db.all(app.synza_stripe_subscription));
  }),
);

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
it.effect(
  "retains exact Free replacement terms and grants permission only to the binding creator",
  () =>
    Effect.gen(function* () {
      const { db, remote, start, version, owner } = yield* fixture;
      const [source] = yield* db.all(app.synza_subscription);
      const usage = { customerId: "org", featureId: "credits" };
      assert.deepStrictEqual(yield* report(db, app, [], { ...usage, amount: 4 }), {
        success: true,
        consumed: 4n,
      });
      const grants = yield* db.all(app.synza_entitlement);
      const activity = yield* db.all(app.synza_activity_log);
      const permission = yield* start(db, input);
      assert(permission._tag === "Dispatch" && permission.route === "direct");
      const [pending] = yield* db.all(app.synza_subscription.where({ phase: "pending" }));
      assert.deepInclude(pending, {
        id: permission.subscriptionId,
        customerId: owner.id,
        sourceAssignmentId: source.id,
        planVersionId: version,
        billingInterval: "month",
        billingIntervalCount: 3,
        timing: "immediate",
        activatedAt: null,
      });
      const requests = remote.requests;
      remote.card = false;
      assert.deepStrictEqual(
        yield* start(db, { ...input, ...urls, forceCheckout: true }, "eur", []),
        { _tag: "Continue", subscriptionId: pending.id, route: "direct" },
      );
      assert.strictEqual(remote.requests, requests);
      assert.deepStrictEqual(yield* db.all(app.synza_subscription.where({ phase: "accepted" })), [
        source,
      ]);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
      assert.deepStrictEqual(yield* check(db, app, [], usage), {
        allowed: true,
        balance: { remaining: 6n },
      });
      assert.deepStrictEqual(yield* db.all(app.synza_activity_log), activity);
      assert.isEmpty(remote.payments);
      assert.strictEqual((yield* Effect.flip(permission.send))._tag, "DirectDispatchUnknown");
      assert.lengthOf(remote.payments, 1);
      const [payment] = remote.payments;
      assert.strictEqual(payment.get("customer"), "cus_org");
      assert.strictEqual(payment.get("default_payment_method"), "pm_org");
      assert.strictEqual(payment.get("items[0][price]"), "price_month_3");
      assert.strictEqual(payment.get("items[0][quantity]"), "1");
      assert.strictEqual(payment.get("payment_behavior"), "allow_incomplete");
      assert.strictEqual(payment.get("collection_method"), "charge_automatically");
      assert.strictEqual(payment.get("payment_settings[payment_method_types][0]"), "card");
      assert.strictEqual(payment.get("metadata[synza_subscription_id]"), pending.id);
    }),
);

// @lat: [[billingApi#Return destinations]]
it.effect("rejects invalid cycles and supplied destinations before selection or Stripe reads", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    for (const [request, reason] of [
      [{ ...input, interval: undefined }, "InvalidBillingCycle"],
      [{ ...input, intervalCount: 2 }, "InvalidBillingCycle"],
      [{ ...input, successUrl: "https://elsewhere.test" }, "ReturnOriginDenied"],
      [{ ...input, cancelUrl: "//elsewhere.test" }, "InvalidDestination"],
      [{ ...input, forceCheckout: true }, "MissingCheckoutDestinations"],
    ] as const) {
      assert.strictEqual((yield* Effect.flip(start(db, request)))._tag, reason);
    }
    assert.strictEqual(remote.requests, 0);
    assert.isEmpty(yield* db.all(app.synza_subscription.where({ phase: "pending" })));
  }),
);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("requires all mapped cycles and does not infer a quarterly count", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    const [monthly] = yield* db.all(
      app.synza_stripe_plan.where({ billingIntervalCount: 1, billingInterval: "month" }),
    );
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_stripe_plan, monthly.id));
    assert.strictEqual((yield* Effect.flip(start(db, input)))._tag, "UnavailablePlan");
    const quarterly = { ...go, prices: go.prices?.filter((price) => price.intervalCount === 3) };
    assert.strictEqual(
      (yield* Effect.flip(start(db, { customerId: "org", planId: "go" }, "usd", [quarterly])))._tag,
      "InvalidBillingCycle",
    );
    assert.strictEqual(remote.requests, 0);
    assert.isEmpty(yield* db.all(app.synza_subscription.where({ phase: "pending" })));
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("preparation binds the new Stripe Customer to the pending selection", () =>
  Effect.gen(function* () {
    const { db, start, owner, remote } = yield* fixture;
    const [old] = yield* db.all(app.synza_stripe_customer);
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_stripe_customer, old.id));
    const result = yield* start(db, input);
    assert(result._tag === "Dispatch" && result.route === "direct");
    const [mapping] = yield* db.all(app.synza_stripe_customer);
    assert.deepInclude(mapping, { customerId: owner.id, stripeCustomerId: "cus_org" });
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(binding, {
      stripeCustomerMappingId: mapping.id,
      pendingSubscriptionId: result.subscriptionId,
    });
    assert.strictEqual(remote.created, 1);
  }),
);

// @lat: [[stripe#Currency changes]]
it.effect("checks all pages and retries preparation on the original selection", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    remote.conflict = true;
    assert.strictEqual((yield* Effect.flip(start(db, input)))._tag, "CurrencyConflict");
    const [pending] = yield* db.all(app.synza_subscription.where({ phase: "pending" }));
    remote.conflict = false;
    remote.card = false;
    assert.strictEqual((yield* Effect.flip(start(db, input)))._tag, "MissingCheckoutDestinations");
    assert.isEmpty(yield* db.all(app.synza_stripe_subscription));
    const revised = plan({ id: "go", group: "other", prices: [{ amount: 20, interval: "year" }] });
    const permission = yield* start(db, { ...input, ...urls }, "eur", [revised]);
    assert(permission._tag === "Dispatch" && permission.route === "checkout");
    assert.strictEqual(permission.subscriptionId, pending.id);
    assert.strictEqual((yield* Effect.flip(permission.send))._tag, "CheckoutDispatchUnknown");
    assert.strictEqual(remote.payments[0].get("line_items[0][price]"), "price_month_3");
    assert.strictEqual(remote.payments[0].get("success_url"), "https://app.test/ok");
    assert.strictEqual(remote.payments[0].get("cancel_url"), "https://app.test/back");
    assert.deepStrictEqual(yield* db.all(app.synza_subscription.where({ phase: "pending" })), [
      pending,
    ]);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("rejected binding grants no permission and leaves the same selection retryable", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    remote.card = false;
    assert.strictEqual((yield* Effect.flip(start(db, input)))._tag, "MissingCheckoutDestinations");
    const assignments = yield* db.all(app.synza_subscription);
    const pending = assignments.find((row) => row.phase === "pending");
    assert.isDefined(pending);
    const grants = yield* db.all(app.synza_entitlement);
    const activity = yield* db.all(app.synza_activity_log);
    const rejection = new JazzError({ operation: "insert", cause: "binding rejected" });
    const rejecting: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const decision = yield* body(tx);
            if ((yield* tx.all(app.synza_stripe_subscription)).length) return yield* rejection;
            return decision;
          }),
        ),
    };
    remote.card = true;
    assert.strictEqual(yield* Effect.flip(start(rejecting, input)), rejection);
    assert.isEmpty(yield* db.all(app.synza_stripe_subscription));
    assert.sameDeepMembers(yield* db.all(app.synza_subscription), assignments);
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
    assert.sameDeepMembers(yield* db.all(app.synza_activity_log), activity);
    assert.isEmpty(remote.payments);
    const retry = yield* start(db, input);
    assert(retry._tag === "Dispatch" && retry.route === "direct");
    assert.strictEqual(retry.subscriptionId, pending.id);
    assert.strictEqual((yield* Effect.flip(retry.send))._tag, "DirectDispatchUnknown");
    assert.strictEqual(remote.payments[0].get("items[0][price]"), "price_month_3");
    assert.lengthOf(yield* db.all(app.synza_stripe_subscription), 1);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("a lost preparation verdict never transfers dispatch permission", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    const uncertain: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if ((yield* db.all(app.synza_stripe_subscription)).length)
                return yield* new JazzError({
                  operation: "serializableTransaction",
                  cause: "lost",
                });
            }),
          ),
        ),
    };
    const error = yield* Effect.flip(start(uncertain, input));
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    assert.isNotNull(binding.pendingSubscriptionId);
    assert.deepInclude(error, {
      _tag: "StartAcceptanceUnknown",
      stage: "binding",
      subscriptionId: binding.pendingSubscriptionId,
    });
    assert.isEmpty(remote.payments);
    assert.deepStrictEqual(yield* start(db, input), {
      _tag: "Continue",
      route: "direct",
      subscriptionId: binding.pendingSubscriptionId,
    });
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("rejects a competing cycle and a different Plan in the occupied Group", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    yield* start(db, input);
    const requests = remote.requests;
    assert.strictEqual(
      (yield* Effect.flip(start(db, { ...input, intervalCount: 1 })))._tag,
      "StartConflict",
    );
    assert.strictEqual(
      (yield* Effect.flip(
        start(db, { customerId: "org", planId: "extra" }, "eur", [{ ...extra, group: "base" }]),
      ))._tag,
      "StartConflict",
    );
    assert.strictEqual(remote.requests, requests);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect.each(["selection", "preparation"] as const)(
  "two backends race at %s and only the creator can dispatch",
  (stage) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { start, remote } = yield* setup(left);
      const competitor = Effect.gen(function* () {
        const first = yield* start(right, { ...input, ...urls, forceCheckout: true });
        assert(first._tag === "Dispatch" && first.route === "checkout");
        assert.strictEqual((yield* Effect.flip(first.send))._tag, "CheckoutDispatchUnknown");
        assert.strictEqual(remote.payments[0].get("line_items[0][price]"), "price_month_3");
        const [binding] = yield* right.all(app.synza_stripe_subscription);
        assert.strictEqual(binding.pendingSubscriptionId, first.subscriptionId);
      });
      const race = beforeFirstCommit(left, competitor);
      const db: JazzDb = {
        ...left,
        serializableTransaction: (body) =>
          (stage === "selection" || remote.requests > 0 ? race : left).serializableTransaction(
            body,
          ),
      };
      const second = yield* start(db, input);
      const pending = yield* left.all(app.synza_subscription.where({ phase: "pending" }));
      assert.lengthOf(pending, 1);
      assert.deepStrictEqual(second, {
        _tag: "Continue",
        route: "checkout",
        subscriptionId: pending[0].id,
      });
      const bindings = yield* left.all(app.synza_stripe_subscription);
      assert.lengthOf(bindings, 1);
      assert.deepInclude(bindings[0], {
        paymentRoute: "checkout",
        pendingSubscriptionId: pending[0].id,
      });
    }),
);

// @lat: [[subscription#Change currency]]
it.effect("different currencies compete at binding without mutual exclusion of both Starts", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { start, remote } = yield* setup(left);
    const request = { customerId: "org", planId: "extra" };
    const competitor = Effect.gen(function* () {
      const first = yield* start(right, request, "eur");
      assert(first._tag === "Dispatch" && first.route === "direct");
      assert.strictEqual((yield* Effect.flip(first.send))._tag, "DirectDispatchUnknown");
      assert.strictEqual(remote.payments[0].get("items[0][price]"), "price_year_1");
    });
    const race = beforeFirstCommit(left, competitor);
    const db: JazzDb = {
      ...left,
      serializableTransaction: (body) =>
        (remote.requests ? race : left).serializableTransaction(body),
    };
    assert.strictEqual((yield* Effect.flip(start(db, input)))._tag, "CurrencyConflict");
    const bindings = yield* left.all(app.synza_stripe_subscription);
    assert.lengthOf(bindings, 1);
    const [vacant] = yield* left.all(app.synza_subscription.where({ billingInterval: "year" }));
    assert.strictEqual(vacant.id, bindings[0].pendingSubscriptionId);
    assert.deepInclude(vacant, {
      sourceAssignmentId: null,
      billingIntervalCount: 1,
      phase: "pending",
    });
    assert.deepStrictEqual(yield* start(left, request, "eur"), {
      _tag: "Continue",
      route: "direct",
      subscriptionId: vacant.id,
    });
  }),
);

// @lat: [[customer#Delete a Customer]]
it.effect.each(["selection", "preparation"] as const)(
  "Customer ID reuse during %s cannot redirect permission",
  (stage) =>
    Effect.gen(function* () {
      const { db, start, client, remote, owner } = yield* fixture;
      const replace = Effect.gen(function* () {
        yield* deleteCustomer(db, app, { id: "org" }, (tx, id) =>
          prepareDelete(tx, app, client, id),
        );
        yield* saveCustomer(db, app, [], "usd", { id: "org" });
      });
      const race = beforeFirstCommit(db, replace);
      const database: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          (stage === "selection" || remote.requests ? race : db).serializableTransaction(body),
      };
      assert.strictEqual((yield* Effect.flip(start(database, input)))._tag, "ChangedCustomer");
      const [current] = yield* db.all(app.synza_customer);
      assert.notStrictEqual(current.id, owner.id);
      assert.isEmpty(yield* db.all(app.synza_subscription));
      assert.isEmpty(yield* db.all(app.synza_stripe_subscription));
    }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("a lost selection verdict prevents provider work and allows preparation on reentry", () =>
  Effect.gen(function* () {
    const { db, start, remote } = yield* fixture;
    const lost = new JazzError({ operation: "serializableTransaction", cause: "lost" });
    const beforeSelection = yield* Effect.flip(
      start({ ...db, serializableTransaction: () => Effect.fail(lost) }, input),
    );
    assert.deepInclude(beforeSelection, {
      _tag: "StartAcceptanceUnknown",
      stage: "selection",
      subscriptionId: Option.none(),
    });
    const uncertain: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(Effect.andThen(Effect.fail(lost))),
    };
    const first = yield* Effect.flip(start(uncertain, input));
    const [pending] = yield* db.all(app.synza_subscription.where({ phase: "pending" }));
    const retry = yield* Effect.flip(start(uncertain, input));
    for (const error of [first, retry]) {
      assert.deepInclude(error, {
        _tag: "StartAcceptanceUnknown",
        stage: "selection",
        subscriptionId: Option.some(pending.id),
      });
    }
    assert.strictEqual(remote.requests, 0);
    assert.isEmpty(yield* db.all(app.synza_stripe_subscription));
    assert.deepInclude(yield* start(db, input), { _tag: "Dispatch", subscriptionId: pending.id });
  }),
);
