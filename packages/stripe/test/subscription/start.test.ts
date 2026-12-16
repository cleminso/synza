import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { report } from "../../../synza/src/entitlement/usage.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { fixture, free, go, setup, usage } from "./fixture.ts";

const basic = { ...free, default: false };
const checkoutRequest = {
  planId: go.id,
  forceCheckout: true,
  successUrl: "https://app.test/done",
  cancelUrl: "https://app.test/back",
};

// @lat: [[subscription#New subscriptions#Plan selection]]
it.effect.each(["free", "paid"] as const)("rechecks the Group when %s commits first", (first) =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { subscribe, checkout, state, customerId, planVersionId } = yield* setup(left, [
      go,
      basic,
    ]);
    const freeRequest = { planId: basic.id };
    const compete = Effect.gen(function* () {
      if (first === "free") {
        assert.strictEqual((yield* subscribe(freeRequest, right)).status, "accepted");
        assert.strictEqual(state.requests, 0);
      } else {
        assert.strictEqual(
          (yield* subscribe(checkoutRequest, right)).status,
          "interaction_required",
        );
      }
    });
    const racing = beforeFirstCommit(left, compete);
    if (first === "free") {
      assert.strictEqual(
        (yield* subscribe(checkoutRequest, racing)).status,
        "interaction_required",
      );
    } else {
      const conflict = yield* Effect.flip(subscribe(freeRequest, racing));
      assert.strictEqual(conflict._tag, "StartConflict");
    }
    const accepted = yield* left.all(app.synza_subscription.where({ phase: "accepted" }));
    const pending = yield* left.all(app.synza_subscription.where({ phase: "pending" }));
    assert.lengthOf(accepted, first === "free" ? 1 : 0);
    const grants = yield* left.all(app.synza_entitlement);
    assert.lengthOf(grants, accepted.length);
    if (first === "free") {
      const [version] = yield* left.all(app.synza_plan_version.where({ planId: basic.id }));
      assert.deepInclude(accepted[0], { customerId, planVersionId: version.id });
      assert.deepInclude(grants[0], { customerId, subscriptionId: accepted[0].id, balance: 10n });
    }
    assert.lengthOf(pending, 1);
    assert.deepInclude(pending[0], {
      customerId,
      planVersionId,
      sourceAssignmentId: accepted[0]?.id ?? null,
    });
    assert.lengthOf(checkout.requests, 1);
    assert.strictEqual(state.creates, 0);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("continues Checkout before consulting changed declarations", () =>
  Effect.gen(function* () {
    const { db, subscribe, checkout, state } = yield* fixture;
    const first = yield* subscribe(checkoutRequest);
    assert.strictEqual(first.status, "interaction_required");
    const [selection] = yield* db.all(app.synza_subscription);
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    const changed = { ...basic, id: go.id };
    for (const declarations of [[], [changed], [go, go]]) {
      assert.deepStrictEqual(yield* subscribe({ planId: go.id }, db, declarations), first);
      assert.deepStrictEqual(yield* db.all(app.synza_subscription), [selection]);
      const bindings = yield* db.all(app.synza_stripe_subscription);
      assert.lengthOf(bindings, 1);
      assert.deepInclude(bindings[0], {
        id: binding.id,
        stripeCustomerMappingId: binding.stripeCustomerMappingId,
        pendingSubscriptionId: selection.id,
        stripeCheckoutSessionId: binding.stripeCheckoutSessionId,
        paymentRoute: "checkout",
      });
    }
    assert.lengthOf(checkout.requests, 1);
    assert.strictEqual(state.creates, 0);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[subscription#Select the current Plan]]
it.effect(
  "keeps an active paid assignment and refuses unsupported changes without Stripe work",
  () =>
    Effect.gen(function* () {
      const { db, subscribe, state, customerId, notifications } = yield* fixture;
      const current = yield* subscribe({ planId: go.id });
      assert.strictEqual(current.status, "accepted");
      const requests = state.requests;
      assert.deepStrictEqual(yield* report(db, app, [], usage), { success: true, consumed: 4n });
      const assignments = yield* db.all(app.synza_subscription);
      const grants = yield* db.all(app.synza_entitlement);
      assert.strictEqual(grants[0].balance, 26n);
      assert.deepStrictEqual(yield* subscribe({ planId: go.id }, db, []), current);
      for (const plan of [basic, { ...go, id: "other" }]) {
        const error = yield* Effect.flip(subscribe({ planId: plan.id }, db, [plan]));
        assert.strictEqual(error._tag, "StartConflict");
      }
      assert.deepStrictEqual(yield* db.all(app.synza_subscription), assignments);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
      assert.strictEqual(state.requests, requests);
      assert.deepStrictEqual(notifications, [customerId]);
    }),
);
