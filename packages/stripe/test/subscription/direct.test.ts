import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import { app } from "#jazz/bindings/jazz.generated.ts";

import { report } from "../../../synza/src/entitlement/usage.ts";
import { apiError, fixture, usage } from "./fixture.ts";

// @lat: [[subscription#New subscriptions#Activation]]
it.effect.each([{ schedule: "sub_sched_go" }, { pending_update: { expires_at: 2592001 } }])(
  "activates paid current terms despite a future change %j",
  (intent) =>
    Effect.gen(function* () {
      const { db, start, subscription } = yield* fixture;
      Object.assign(subscription, intent);
      assert.strictEqual((yield* start()).status, "accepted");
      assert.isTrue((yield* report(db, app, [], usage)).success);
    }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect.each(["cancel_at", "cancel_at_period_end"])(
  "does not assume unlimited access when %s is missing",
  (field) =>
    Effect.gen(function* () {
      const { db, subscription, start } = yield* fixture;
      Reflect.deleteProperty(subscription, field);
      assert.strictEqual((yield* Effect.flip(start()))._tag, "InvalidStripeResponse");
      assert.isEmpty(yield* db.all(app.synza_entitlement));
    }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect("does not activate paid terms at the verified cutoff", () =>
  Effect.gen(function* () {
    const { db, start, subscription } = yield* fixture;
    Object.assign(subscription, { cancel_at: 3600 });
    yield* TestClock.adjust("1 hour");
    assert.strictEqual((yield* start()).status, "pending");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("uses the fresh expanded initial invoice but never substitutes a later invoice", () =>
  Effect.gen(function* () {
    const { db, start, state, invoice, subscription } = yield* fixture;
    state.readSubscription = (query) =>
      Response.json(
        query.get("expand[0]") === "latest_invoice"
          ? { ...subscription, latest_invoice: invoice }
          : subscription,
      );
    state.invoiceResponse = apiError;
    subscription.status = "incomplete";
    assert.strictEqual((yield* start()).status, "pending");
    subscription.status = "active";
    const initial = { ...invoice, status: "open", amount_remaining: 400, amount_paid: 0 };
    invoice.id = "in_later";
    state.invoiceResponse = () => Response.json(initial);
    assert.strictEqual((yield* Effect.flip(start()))._tag, "PaymentRequired");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    invoice.id = "in_go";
    assert.strictEqual((yield* start()).status, "accepted");
    assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[invoice#Payment attention]]
it.effect("offers SDK authentication when the hosted invoice cannot be displayed", () =>
  Effect.gen(function* () {
    const { db, requireAuthentication, intent, invoice, start } = yield* fixture;
    requireAuthentication();
    // @lat: [[billingApi#Shared representations]]
    invoice.hosted_invoice_url = "https://pay.test/current";
    invoice.total = Number.MAX_SAFE_INTEGER + 1;
    const result = yield* start();
    assert(result.status === "interaction_required");
    assert.isNull(result.invoice);
    assert.deepStrictEqual(result.requiredAction, {
      type: "use_stripe_sdk",
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
    });
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("refuses activation without item pagination evidence", () =>
  Effect.gen(function* () {
    const { start, subscription, db } = yield* fixture;
    Reflect.deleteProperty(subscription.items, "has_more");
    assert.strictEqual((yield* Effect.flip(start()))._tag, "InvalidStripeResponse");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);
