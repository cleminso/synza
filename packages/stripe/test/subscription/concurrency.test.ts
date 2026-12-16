import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { report } from "../../../synza/src/entitlement/usage.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { apiError, fixture, go, list, setup, usage } from "./fixture.ts";

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.effect("a replaced claim cannot save recovered links after a failed payment read", () =>
  Effect.gen(function* () {
    const { start, state, deliver, db, requireAuthentication } = yield* fixture;
    requireAuthentication();
    state.createResponse = apiError;
    assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
    const original = yield* db.all(app.synza_stripe_subscription);
    const gate = yield* Deferred.make<(response: Response) => void>();
    state.intentResponse = () =>
      new Promise<Response>((resolve) => {
        Deferred.doneUnsafe(gate, Effect.succeed(resolve));
      });
    const retry = () => Effect.flip(deliver("evt_takeover", "invoice.payment_action_required"));
    const first = yield* Effect.forkChild(retry());
    const release = yield* Deferred.await(gate);
    yield* TestClock.adjust("5 minutes");
    state.listSubscriptions = () => list([]);
    assert.strictEqual((yield* retry())._tag, "UnresolvedDirectStart");
    const replacement = yield* db.all(app.synza_stripe_webhook_event);
    assert.deepInclude(replacement[0], { status: "failed", attemptCount: 2 });
    release(apiError());
    assert.strictEqual((yield* Fiber.join(first))._tag, "LostClaim");
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_subscription), original);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_webhook_event), replacement);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect(
  "a competing Start that finishes preparation after activation returns the same assignment",
  () =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { start, state, metadata } = yield* setup(left, [go]);
      const gate = yield* Deferred.make<() => void>();
      const listSubscriptions = state.listSubscriptions;
      state.listSubscriptions = (query) =>
        new Promise<Response>((resolve) => {
          state.listSubscriptions = listSubscriptions;
          Deferred.doneUnsafe(
            gate,
            Effect.succeed(() => resolve(listSubscriptions(query))),
          );
        });
      const slower = yield* start().pipe(Effect.forkChild);
      const release = yield* Deferred.await(gate);
      const first = yield* start(right);
      release();
      assert.deepStrictEqual(first, { status: "accepted", paymentUrl: null });
      assert.deepStrictEqual(yield* Fiber.join(slower), first);
      assert.strictEqual(state.creates, 1);
      const assignments = yield* left.all(app.synza_subscription);
      assert.lengthOf(assignments, 1);
      assert.deepInclude(assignments[0], { id: metadata.synza_subscription_id, phase: "accepted" });
      assert.lengthOf(yield* left.all(app.synza_entitlement), 1);
    }),
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.effect.each(["valid", "lost", "malformed invoice"])(
  "invoice-first activation wins before a %s create response without repeating grants",
  (response) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { state, subscription, start, deliver, customerId, metadata } = yield* setup(left, [
        go,
      ]);
      const gate = yield* Deferred.make<(response: Response) => void>();
      state.createResponse = () =>
        new Promise<Response>((resolve) => Deferred.doneUnsafe(gate, Effect.succeed(resolve)));
      const command = yield* start().pipe(Effect.forkChild);
      const release = yield* Deferred.await(gate);
      yield* deliver("evt_first", "invoice.paid", right);
      assert.isTrue((yield* report(right, app, [], usage)).success);
      const assignments = yield* right.all(app.synza_subscription);
      const grants = yield* right.all(app.synza_entitlement);
      const subscriptionId = metadata.synza_subscription_id;
      assert.lengthOf(assignments, 1);
      assert.deepInclude(assignments[0], { id: subscriptionId, customerId, phase: "accepted" });
      assert.lengthOf(grants, 1);
      assert.deepInclude(grants[0], { subscriptionId, customerId, balance: 26n });
      state.invoiceResponse = apiError;
      const latest_invoice = response === "valid" ? subscription.latest_invoice : "bad id";
      release(
        response === "lost" ? apiError() : Response.json({ ...subscription, latest_invoice }),
      );
      assert.strictEqual((yield* Fiber.join(command)).status, "accepted");
      assert.deepStrictEqual(yield* left.all(app.synza_subscription), assignments);
      assert.deepStrictEqual(yield* left.all(app.synza_entitlement), grants);
      assert.lengthOf(
        yield* left.all(app.synza_activity_log.where({ kind: "subscription.activated" })),
        1,
      );
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[subscription#Subscription results]]
it.effect.each(["current", "ended"])("failed verification respects the %s assignment", (phase) =>
  Effect.gen(function* () {
    const { db, start, state, invoice, deliver, metadata } = yield* fixture;
    const gate = yield* Deferred.make<() => void>();
    state.invoiceResponse = () =>
      new Promise<Response>((resolve) => {
        state.invoiceResponse = () => Response.json(invoice);
        Deferred.doneUnsafe(
          gate,
          Effect.succeed(() => resolve(apiError())),
        );
      });
    const command = yield* Effect.forkChild(Effect.exit(start()));
    const release = yield* Deferred.await(gate);
    yield* deliver("evt_first", "invoice.paid");
    if (phase === "ended")
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_subscription, metadata.synza_subscription_id, { endedAt: new Date(1) }),
      );
    release();
    const result = yield* Fiber.join(command);
    if (phase === "current") {
      assert(Exit.isSuccess(result));
      assert.strictEqual(result.value.status, "accepted");
    } else {
      assert(Exit.isFailure(result));
      assert.sameMembers(
        result.cause.reasons.filter(Cause.isFailReason).map(({ error }) => error._tag),
        ["ChangedStart", "StripeReadFailed"],
      );
    }
    assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.effect.each([
  { status: "past_due", result: "pending", grants: 0 },
  { status: "active", result: "accepted", grants: 1 },
])("delayed activation refreshes to $status after a failed renewal", ({ status, result, grants }) =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { start, deliver, invoice, subscription, item, state } = yield* setup(left, [go]);
    // Stripe collected the initial payment, but Synza could not verify it.
    state.invoiceResponse = apiError;
    assert.strictEqual((yield* Effect.flip(start()))._tag, "StripeReadFailed");
    const gate = yield* Deferred.make<(response: Response) => void>();
    state.invoiceResponse = () =>
      new Promise<Response>((resolve) => Deferred.doneUnsafe(gate, Effect.succeed(resolve)));
    const earlier = yield* start().pipe(Effect.forkChild);
    const release = yield* Deferred.await(gate);
    state.invoiceResponse = () => Response.json(invoice);
    subscription.latest_invoice = "in_renewal";
    item.current_period_start = item.current_period_end;
    item.current_period_end += 30 * 86400;
    subscription.status = "past_due";
    yield* deliver("evt_confirm", "customer.subscription.updated", right);
    subscription.status = status;
    let refreshed = false;
    state.readSubscription = () => {
      refreshed = true;
      return Response.json(subscription);
    };
    release(Response.json(invoice));
    assert.strictEqual((yield* Fiber.join(earlier)).status, result);
    assert.isTrue(refreshed);
    assert.lengthOf(yield* left.all(app.synza_entitlement), grants);
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.effect(
  "an unchanged incomplete confirmation invalidates an obsolete authentication action",
  () =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { start, deliver, intent, state, requireAuthentication } = yield* setup(left, [go]);
      requireAuthentication();
      assert.strictEqual((yield* start()).status, "interaction_required");
      const gate = yield* Deferred.make<(response: Response) => void>();
      state.intentResponse = () =>
        new Promise<Response>((resolve) => Deferred.doneUnsafe(gate, Effect.succeed(resolve)));
      const earlier = yield* start().pipe(Effect.forkChild);
      const release = yield* Deferred.await(gate);
      const beforeAuthentication = Response.json(intent);
      intent.status = "processing";
      state.intentResponse = () => Response.json({ ...intent, next_action: null });
      yield* deliver("evt_processing", "customer.subscription.updated", right);
      release(beforeAuthentication);
      assert.strictEqual((yield* Fiber.join(earlier)).status, "pending");
      assert.isEmpty(yield* left.all(app.synza_entitlement));
      assert.strictEqual(state.creates, 1);
    }),
);
