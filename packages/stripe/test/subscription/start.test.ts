import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { stripe } from "@synza/stripe";
import { createSynza } from "synza";
import { createSynza as createScopedSynza } from "synza/effect";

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

// @lat: [[billingApi#Execution surfaces]]
it.live.each(["direct", "checkout"])(
  "shares %s Start and spent units across Promise and Effect",
  (route) =>
    Effect.gen(function* () {
      const jazz = yield* Effect.acquireRelease(
        Effect.sync(() => createJazz({ app, permissions, store: memory() })),
        (backend) => Effect.promise(() => backend.close()),
      );
      yield* Effect.promise(() => jazz.ready());
      const { client, state, checkout } = yield* setup(Jazz.fromDb(jazz.db), [go]);
      const options = {
        storage: { type: "host", load: () => ({ jazz, app }) },
        plans: [go],
        approvedReturnOrigins: checkout.origins,
        provider: stripe({
          client,
          account: "acct_go",
          livemode: false,
          webhookSecret: "whsec_go",
        }),
      } as const;
      const promise = yield* Effect.acquireRelease(
        Effect.sync(() => createSynza(options)),
        (billing) => Effect.promise(() => billing.close()),
      );
      const billing = yield* createScopedSynza(options);
      const input = { customerId: usage.customerId, planId: go.id };
      const { customerId, featureId } = usage;
      if (route === "checkout") {
        const result = yield* billing.subscribe({ customerId, ...checkoutRequest });
        assert.deepInclude(result, {
          status: "interaction_required",
          paymentUrl: checkout.session.url,
        });
        assert.isFalse((yield* billing.check({ customerId, featureId })).allowed);
        checkout.complete();
      }
      assert.strictEqual(
        (yield* Effect.promise(() => promise.subscribe(input))).status,
        "accepted",
      );
      assert.deepStrictEqual(yield* billing.report(usage), { success: true, consumed: 4n });
      const requests = state.requests;
      assert.strictEqual((yield* billing.subscribe(input)).status, "accepted");
      assert.deepStrictEqual(
        (yield* Effect.promise(() => promise.check({ customerId, featureId }))).balance,
        { remaining: 26n },
      );
      assert.strictEqual(state.creates, route === "direct" ? 1 : 0);
      assert.lengthOf(checkout.requests, route === "checkout" ? 1 : 0);
      assert.strictEqual(state.requests, requests);
    }),
);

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
