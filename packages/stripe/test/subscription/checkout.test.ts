import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { report } from "../../../synza/src/entitlement/usage.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { apiError, fixture, free, go, list, setup, usage } from "./fixture.ts";

const input = {
  forceCheckout: true,
  successUrl: "https://app.test/done",
  cancelUrl: "https://app.test/back",
};

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect("retains the Session identity when the link verdict is lost", () =>
  Effect.gen(function* () {
    const { db, startCheckout, checkout, metadata } = yield* fixture;
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        checkout.requests.length
          ? db
              .serializableTransaction(body)
              .pipe(
                Effect.andThen(
                  Effect.fail(
                    new JazzError({ operation: "serializableTransaction", cause: "lost" }),
                  ),
                ),
              )
          : db.serializableTransaction(body),
    };
    assert.deepInclude(yield* Effect.flip(startCheckout(input, lost)), {
      _tag: "CheckoutLinkFailed",
      outcome: "unknown",
      sessionId: "cs_go",
      subscriptionId: metadata.synza_subscription_id,
    });
    checkout.list = () => list([]);
    assert.deepInclude(yield* startCheckout({}), {
      status: "interaction_required",
      paymentUrl: checkout.session.url,
    });
    assert.lengthOf(checkout.requests, 1);
  }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect(
  "retains a uniquely recovered Session when Subscription verification is unavailable",
  () =>
    Effect.gen(function* () {
      const { db, startCheckout, checkout, state, deliver, subscription } = yield* fixture;
      checkout.create = apiError;
      yield* Effect.flip(startCheckout(input));
      checkout.complete();
      state.readSubscription = apiError;
      assert.strictEqual(
        (yield* Effect.flip(deliver("evt_first", "invoice.paid")))._tag,
        "StripeReadFailed",
      );
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.strictEqual(binding.stripeCheckoutSessionId, "cs_go");
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      checkout.list = () => list([]);
      state.readSubscription = () => Response.json(subscription);
      yield* deliver("evt_first", "invoice.paid");
      assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
      assert.lengthOf(checkout.requests, 1);
    }),
);

// @lat: [[billingApi#Return destinations]]
it.effect("reauthorizes original Session destinations only for navigation", () =>
  Effect.gen(function* () {
    const { db, startCheckout, checkout, metadata, state } = yield* fixture;
    const { session, requests, origins } = checkout;
    const interaction = { status: "interaction_required", paymentUrl: session.url } as const;
    assert.deepInclude(yield* startCheckout(input), interaction);
    const [target] = yield* db.all(app.synza_subscription);
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(binding, {
      stripeCheckoutSessionId: session.id,
      pendingSubscriptionId: target.id,
    });
    assert.strictEqual(metadata.synza_subscription_id, target.id);
    assert.strictEqual(session.client_reference_id, target.id);
    for (const [key, value] of Object.entries({
      customer: "cus_org",
      mode: "subscription",
      "line_items[0][price]": "price_go",
      "line_items[0][quantity]": "1",
      "allowed_payment_method_types[0]": "card",
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    }))
      assert.strictEqual(requests[0].get(key), value);
    assert.deepInclude(yield* startCheckout({}), interaction);
    origins.push("https://new.test");
    const changed = { successUrl: "https://new.test/ok", cancelUrl: "https://new.test/back" };
    assert.deepInclude(yield* startCheckout(changed), interaction);
    session.success_url = changed.successUrl;
    origins.shift();
    assert.deepInclude(yield* Effect.flip(startCheckout(changed)), {
      _tag: "ReturnOriginDenied",
      field: "cancelUrl",
    });
    session.success_url = input.successUrl;
    assert.strictEqual((yield* Effect.flip(startCheckout(changed)))._tag, "ReturnOriginDenied");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    checkout.complete("no_payment_required");
    assert.deepStrictEqual(yield* startCheckout(changed), { status: "accepted", paymentUrl: null });
    assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
    assert.lengthOf(requests, 1);
    assert.strictEqual(state.creates, 0);
  }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["customer", "parent", "status"] as const)(
  "rejects conflicting invoice-first Checkout evidence: %s",
  (field) =>
    Effect.gen(function* () {
      const { db, checkout, startCheckout, invoice, deliver } = yield* fixture;
      yield* startCheckout(input);
      checkout.complete();
      if (field === "customer") invoice.customer = "cus_other";
      if (field === "parent") invoice.parent.subscription_details.subscription = "sub_other";
      if (field === "status") invoice.status = "invalid";
      const failure = yield* Effect.flip(deliver("evt_conflict", "invoice.paid"));
      assert.strictEqual(
        failure._tag,
        field === "status" ? "InvalidStripeResponse" : "DirectMismatch",
      );
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.isNull(binding.stripeInvoiceId);
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
      assert.lengthOf(yield* db.all(app.synza_stripe_webhook_event.where({ status: "failed" })), 1);
    }),
);

// @lat: [[stripe#Verification by operation]]
it.effect.each(["command invoice", "Session invoice", "invoice PaymentIntent"] as const)(
  "keeps verified Checkout links after a failed %s read",
  (read) =>
    Effect.gen(function* () {
      const { db, checkout, startCheckout, deliver, requireAuthentication, state } = yield* fixture;
      yield* startCheckout(input);
      const [original] = yield* db.all(app.synza_stripe_subscription);
      const [selection] = yield* db.all(app.synza_subscription);
      checkout.complete("unpaid");
      requireAuthentication();
      const intent = read === "invoice PaymentIntent";
      if (intent) state.intentResponse = apiError;
      else state.invoiceResponse = apiError;
      const failure =
        read === "command invoice"
          ? yield* Effect.flip(startCheckout({}))
          : yield* Effect.flip(
              deliver(
                "evt_auth",
                intent ? "invoice.payment_action_required" : "checkout.session.completed",
              ),
            );
      assert.strictEqual(failure._tag, "StripeReadFailed");
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(binding, {
        id: original.id,
        stripeCustomerMappingId: original.stripeCustomerMappingId,
        pendingSubscriptionId: selection.id,
        stripeCheckoutSessionId: "cs_go",
        stripeSubscriptionId: "sub_go",
        stripeInvoiceId: "in_go",
        currentAssignmentId: null,
      });
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      if (read !== "command invoice")
        assert.lengthOf(
          yield* db.all(app.synza_stripe_webhook_event.where({ status: "failed" })),
          1,
        );
    }),
);

// @lat: [[invoice#Payment attention]]
it.effect(
  "continues an unpaid Checkout invoice without treating invoice settlement as Session settlement",
  () =>
    Effect.gen(function* () {
      const { db, checkout, startCheckout, invoice, deliver } = yield* fixture;
      yield* startCheckout(input);
      checkout.complete("unpaid");
      invoice.status = "open";
      invoice.hosted_invoice_url = "https://invoice.stripe.com/i/go";
      invoice.amount_paid = 0;
      invoice.amount_remaining = 400;
      yield* deliver("evt_fail", "invoice.payment_failed");
      const result = yield* startCheckout({});
      assert(result.status === "interaction_required");
      assert.strictEqual(result.invoice?.hostedUrl, invoice.hosted_invoice_url);
      assert.lengthOf(
        yield* db.all(app.synza_activity_log.where({ kind: "invoice.attention_required" })),
        1,
      );
      invoice.status = "paid";
      assert.strictEqual((yield* startCheckout({})).status, "pending");
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.lengthOf(checkout.requests, 1);
    }),
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.effect("a stale open Session cannot return navigation after webhook activation", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { checkout, startCheckout, deliver } = yield* setup(left, [go]);
    yield* startCheckout(input);
    const gate = yield* Deferred.make<() => void>();
    checkout.read = () =>
      new Promise((resolve) => {
        const open = Response.json(checkout.session);
        checkout.read = () => Response.json(checkout.session);
        Deferred.doneUnsafe(
          gate,
          Effect.succeed(() => resolve(open)),
        );
      });
    const command = yield* startCheckout({}).pipe(Effect.forkChild);
    const release = yield* Deferred.await(gate);
    checkout.complete();
    yield* deliver("evt_done", "checkout.session.completed", right);
    release();
    assert.deepStrictEqual(yield* Fiber.join(command), { status: "accepted", paymentUrl: null });
    assert.lengthOf(yield* left.all(app.synza_entitlement), 1);
    assert.lengthOf(checkout.requests, 1);
  }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect.each(["invoice.paid", "customer.subscription.created", "checkout.session.completed"])(
  "%s recovers lost Checkout through the original Session",
  (event) =>
    Effect.gen(function* () {
      const {
        db,
        startCheckout,
        deliver,
        checkout,
        subscription,
        metadata,
        notifications,
        customerId,
      } = yield* fixture;
      checkout.create = apiError;
      assert.strictEqual(
        (yield* Effect.flip(startCheckout(input)))._tag,
        "CheckoutDispatchUnknown",
      );
      checkout.complete("unpaid");
      checkout.list = (query) => {
        assert.strictEqual(query.get("customer"), "cus_org");
        return query.has("starting_after")
          ? list([checkout.session])
          : list([{ ...checkout.session, id: "cs_other", client_reference_id: "another" }], true);
      };
      yield* deliver("evt_first", event);
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(binding, {
        stripeCheckoutSessionId: "cs_go",
        stripeSubscriptionId: "sub_go",
        stripeInvoiceId: "in_go",
        pendingSubscriptionId: metadata.synza_subscription_id,
      });
      checkout.complete();
      subscription.status = "incomplete";
      assert.strictEqual((yield* startCheckout({})).status, "pending");
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      subscription.status = "active";
      assert.isEmpty(notifications);
      yield* deliver("evt_second", "checkout.session.completed");
      assert.deepStrictEqual(notifications, [customerId]);
      yield* report(db, app, [], usage);
      yield* deliver("evt_third", "invoice.paid");
      yield* deliver("evt_second", "checkout.session.completed");
      assert.deepStrictEqual(notifications, [customerId]);
      const grants = yield* db.all(app.synza_entitlement);
      assert.lengthOf(grants, 1);
      assert.deepInclude(grants[0], {
        balance: 26n,
        subscriptionId: metadata.synza_subscription_id,
      });
      assert.lengthOf(
        yield* db.all(app.synza_activity_log.where({ kind: "subscription.activated" })),
        1,
      );
      assert.lengthOf(
        yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })),
        3,
      );
      assert.lengthOf(checkout.requests, 1);
    }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("missing and ambiguous Session evidence cannot close or restart Checkout", () =>
  Effect.gen(function* () {
    const { db, startCheckout, checkout } = yield* fixture;
    checkout.create = apiError;
    assert.strictEqual((yield* Effect.flip(startCheckout(input)))._tag, "CheckoutDispatchUnknown");
    const { session } = checkout;
    for (const matches of [[], [session, { ...session, id: "cs_second" }]]) {
      checkout.list = () => list(matches);
      assert.deepInclude(yield* Effect.flip(startCheckout({})), {
        _tag: "UnresolvedCheckout",
        reason: matches.length ? "ambiguous" : "missing",
        subscriptionId: session.client_reference_id,
      });
      assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
    }
    checkout.list = () => list([session]);
    session.status = "expired";
    session.payment_status = "paid";
    assert.deepInclude(yield* Effect.flip(startCheckout({})), {
      _tag: "InvalidStripeResponse",
      field: "Checkout settlement",
    });
    assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
    session.payment_status = "unpaid";
    assert.strictEqual((yield* Effect.flip(startCheckout({})))._tag, "ClosedStart");
    assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "closed" })), 1);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.lengthOf(checkout.requests, 1);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("retains late Checkout payment links without reopening an expired selection", () =>
  Effect.gen(function* () {
    const { db, startCheckout, checkout, deliver } = yield* fixture;
    yield* startCheckout(input);
    checkout.session.status = "expired";
    assert.strictEqual((yield* Effect.flip(startCheckout({})))._tag, "ClosedStart");
    const [closed] = yield* db.all(app.synza_subscription);
    assert.strictEqual(closed.phase, "closed");
    checkout.complete();
    yield* deliver("evt_late", "checkout.session.completed");
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(binding, {
      pendingSubscriptionId: closed.id,
      currentAssignmentId: null,
      stripeSubscriptionId: "sub_go",
      stripeInvoiceId: "in_go",
    });
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), [closed]);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.lengthOf(
      yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })),
      1,
    );
    assert.lengthOf(checkout.requests, 1);
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect.each([
  "owner",
  "reference",
  "Session Price",
  "applied Price",
  "mode",
  "subscription",
] as const)("rejects wrong Checkout %s before receipt completion", (field) =>
  Effect.gen(function* () {
    const { db, startCheckout, checkout, deliver, item } = yield* fixture;
    yield* startCheckout(input);
    checkout.complete();
    const { session } = checkout;
    switch (field) {
      case "owner":
        session.customer = "cus_other";
        break;
      case "reference":
        session.client_reference_id = "other";
        break;
      case "Session Price":
        session.line_items.data[0].price.id = "price_other";
        assert.strictEqual(item.price.id, "price_go");
        break;
      case "applied Price":
        item.price.id = "price_other";
        assert.strictEqual(session.line_items.data[0].price.id, "price_go");
        break;
      case "mode":
        session.mode = "payment";
        break;
      case "subscription":
        session.subscription = null;
        break;
    }
    const mismatch = { _tag: "CheckoutMismatch", field: "Session ownership or selection" } as const;
    const expected = {
      owner: mismatch,
      reference: mismatch,
      mode: mismatch,
      "Session Price": { _tag: "CheckoutMismatch", field: "line items" },
      "applied Price": { _tag: "DirectMismatch", field: "applied terms" },
      subscription: { _tag: "InvalidStripeResponse", field: "linked Subscription" },
    } as const;
    assert.deepInclude(yield* Effect.flip(deliver("evt_bad", "invoice.paid")), expected[field]);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })));
    assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
  }),
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.effect(
  "a competing Checkout caller recovers the Session and replaces Free once before dispatch returns",
  () =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { startCheckout, checkout, metadata } = yield* setup(left, [go, free]);
      const [source] = yield* left.all(app.synza_subscription);
      yield* report(left, app, [], usage);
      const gate = yield* Deferred.make<() => void>();
      checkout.create = () =>
        new Promise((resolve) => {
          const open = Response.json(checkout.session);
          Deferred.doneUnsafe(
            gate,
            Effect.succeed(() => resolve(open)),
          );
        });
      const command = yield* startCheckout(input).pipe(Effect.forkChild);
      const release = yield* Deferred.await(gate);
      checkout.complete();
      const result = yield* startCheckout({}, right);
      release();
      assert.strictEqual(result.status, "accepted");
      assert.deepStrictEqual(yield* Fiber.join(command), result);
      assert.lengthOf(checkout.requests, 1);
      const grants = yield* left.all(app.synza_entitlement);
      assert.lengthOf(grants, 2);
      assert.deepInclude(
        grants.find((g) => g.subscriptionId === source.id),
        { balance: 6n },
      );
      assert.deepInclude(
        grants.find((g) => g.subscriptionId === metadata.synza_subscription_id),
        { balance: 30n },
      );
      assert.lengthOf(
        yield* left.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
        1,
      );
    }),
);
