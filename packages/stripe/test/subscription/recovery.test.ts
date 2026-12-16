import { assert, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { app } from "#jazz/bindings/jazz.generated.ts";
import { createDirect } from "#subscription/requests.ts";

import { report } from "../../../synza/src/entitlement/usage.ts";
import { apiError, fixture, list, usage } from "./fixture.ts";

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect("retries a lost Direct POST with the same key and parameters", () =>
  Effect.gen(function* () {
    const requests: Array<{ key: string | null; body: string }> = [];
    const client = new Stripe("sk_test_local", {
      maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(async (input, init) => {
        const request = new Request(input, init);
        requests.push({ key: request.headers.get("Idempotency-Key"), body: await request.text() });
        if (requests.length === 1) throw new Error("response lost");
        return Response.json({
          object: "subscription",
          id: "sub_go",
          customer: "cus_org",
          metadata: { synza_subscription_id: "selection" },
          latest_invoice: "in_go",
        });
      }),
    });
    const result = yield* createDirect(client, {
      subscriptionId: "selection",
      stripeCustomerId: "cus_org",
      cardId: "pm_org",
      stripePriceId: "price_go",
    });
    assert.deepStrictEqual(result.links, {
      stripeSubscriptionId: "sub_go",
      stripeInvoiceId: "in_go",
    });
    assert.lengthOf(requests, 2);
    assert.isOk(requests[0].key);
    assert.deepStrictEqual(requests[1], requests[0]);
  }),
);

// @lat: [[stripe#Provider boundary]]
it.effect("distinguishes a rejected create from a lost response without redispatch", () =>
  Effect.gen(function* () {
    const { start, state, db } = yield* fixture;
    state.createResponse = () =>
      Response.json(
        { error: { type: "invalid_request_error", message: "Unauthorized" } },
        { status: 401 },
      );
    assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchRejected");
    state.listSubscriptions = () => list([]);
    assert.strictEqual((yield* Effect.flip(start()))._tag, "UnresolvedDirectStart");
    assert.strictEqual(state.creates, 1);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect.each(["command", "webhook"])(
  "keeps the recovered Subscription when the %s cannot read the initial invoice",
  (path) =>
    Effect.gen(function* () {
      const { start, deliver, state, db, subscription, invoice, metadata } = yield* fixture;
      state.createResponse = apiError;
      assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
      state.invoiceResponse = apiError;
      const webhook = deliver("evt_start", "customer.subscription.created");
      const failure =
        path === "command" ? yield* Effect.flip(start()) : yield* Effect.flip(webhook);
      assert.strictEqual(failure._tag, "StripeReadFailed");
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(binding, {
        pendingSubscriptionId: metadata.synza_subscription_id,
        stripeSubscriptionId: subscription.id,
        stripeInvoiceId: null,
      });
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })));
      state.listSubscriptions = () => list([]);
      state.invoiceResponse = () => Response.json(invoice);
      if (path === "webhook") {
        yield* webhook;
        const [receipt] = yield* db.all(app.synza_stripe_webhook_event);
        assert.strictEqual(receipt.status, "processed");
      } else assert.strictEqual((yield* start()).status, "accepted");
      const [accepted] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(accepted, {
        id: binding.id,
        currentAssignmentId: metadata.synza_subscription_id,
        stripeInvoiceId: invoice.id,
      });
      assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect.each(["command", "invoice"])(
  "keeps recovered links after a failed %s payment read",
  (path) =>
    Effect.gen(function* () {
      const { start, state, deliver, db, requireAuthentication, intent, metadata } = yield* fixture;
      requireAuthentication();
      state.createResponse = apiError;
      assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
      state.intentResponse = apiError;
      const failure =
        path === "command"
          ? yield* Effect.flip(start())
          : yield* Effect.flip(deliver("evt_action", "invoice.payment_action_required"));
      assert.strictEqual(failure._tag, "StripeReadFailed");
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(binding, {
        pendingSubscriptionId: metadata.synza_subscription_id,
        stripeSubscriptionId: "sub_go",
        stripeInvoiceId: "in_go",
      });
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })));
      state.listSubscriptions = () => list([]);
      state.intentResponse = () => Response.json(intent);
      assert.strictEqual((yield* start()).status, "interaction_required");
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect.each(["command", "invoice"])(
  "keeps the %s recovery evidence if Jazz cannot confirm it",
  (path) =>
    Effect.gen(function* () {
      const { start, state, deliver, db, requireAuthentication, metadata } = yield* fixture;
      requireAuthentication();
      state.createResponse = apiError;
      assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
      state.intentResponse = apiError;
      for (const outcome of ["not_saved", "unknown"] as const) {
        const error = new JazzError({
          operation: outcome === "unknown" ? "serializableTransaction" : "update",
          cause: "private",
        });
        const broken: JazzDb = {
          ...db,
          serializableTransaction: (body) => {
            let saving = false;
            return db
              .serializableTransaction((tx) =>
                body({
                  ...tx,
                  update: (table, id, values) => {
                    if (Object.is(table, app.synza_stripe_subscription)) {
                      saving = true;
                      if (outcome === "not_saved") return Effect.fail(error);
                    }
                    return tx.update(table, id, values);
                  },
                }),
              )
              .pipe(Effect.tap(() => (saving ? Effect.fail(error) : Effect.void)));
          },
        };
        const failure =
          path === "command"
            ? yield* Effect.flip(start(broken))
            : yield* Effect.flip(deliver("evt_links", "invoice.payment_action_required", broken));
        assert.deepInclude(failure, {
          _tag: "DirectLinksFailed",
          subscriptionId: metadata.synza_subscription_id,
          outcome,
        });
        if (failure._tag !== "DirectLinksFailed") return assert.fail("Missing payment links");
        assert.deepStrictEqual(failure.links, {
          stripeSubscriptionId: "sub_go",
          stripeInvoiceId: "in_go",
        });
        assert.strictEqual(Redacted.value<unknown>(failure.cause), error);
        assert(failure.readFailure);
        assert.strictEqual(Redacted.value(failure.readFailure)._tag, "StripeReadFailed");
        assert.notInclude(JSON.stringify(failure), "private");
        const [binding] = yield* db.all(app.synza_stripe_subscription);
        assert.strictEqual(binding.stripeInvoiceId, outcome === "unknown" ? "in_go" : null);
        if (path === "invoice") {
          const [receipt] = yield* db.all(app.synza_stripe_webhook_event);
          assert.deepInclude(
            receipt,
            outcome === "unknown"
              ? { status: "processing", lastFailureCode: null }
              : { status: "failed", lastFailureCode: "LOCAL_ACCEPTANCE" },
          );
        }
      }
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[invoice#Payment attention]]
it.effect.each(["bound", "lost"])("recovers a draft with %s Subscription links", (path) =>
  Effect.gen(function* () {
    const { db, state, start, deliver, subscription, invoice } = yield* fixture;
    state.createResponse =
      path === "lost" ? apiError : () => Response.json({ ...subscription, latest_invoice: null });
    invoice.status = "draft";
    Object.assign(invoice.parent.subscription_details, {
      metadata: path === "lost" ? { synza_subscription_id: "other_selection" } : null,
    });
    Object.assign(invoice, { last_finalization_error: { type: "invalid_request_error" } });
    state.invoiceResponse = apiError;
    assert.strictEqual(
      (yield* Effect.flip(start()))._tag,
      path === "lost" ? "DirectDispatchUnknown" : "StripeReadFailed",
    );
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(binding, {
      stripeSubscriptionId: path === "lost" ? null : "sub_go",
      stripeInvoiceId: null,
    });
    state.invoiceResponse = () => Response.json(invoice);
    if (path === "lost") {
      state.listSubscriptions = () =>
        list([subscription, { ...subscription, id: "sub_duplicate" }]);
      assert.deepInclude(yield* Effect.flip(deliver("evt_draft", "invoice.finalization_failed")), {
        _tag: "UnresolvedDirectStart",
        reason: "ambiguous",
      });
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_subscription), [binding]);
      assert.isEmpty(
        yield* db.all(app.synza_activity_log.where({ kind: "invoice.attention_required" })),
      );
      state.listSubscriptions = () => list([subscription]);
    }
    yield* deliver("evt_draft", "invoice.finalization_failed");
    yield* deliver("evt_draft_again", "invoice.finalization_failed");
    const [linked] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(linked, {
      id: binding.id,
      stripeSubscriptionId: subscription.id,
      stripeInvoiceId: invoice.id,
    });
    assert.strictEqual(state.creates, 1);
    const facts = yield* db.all(
      app.synza_activity_log.where({ kind: "invoice.attention_required" }),
    );
    assert.lengthOf(facts, 1);
    const [fact] = facts;
    assert.deepInclude(fact.details, {
      invoiceId: invoice.id,
      condition: "finalization_failed",
      action: "correct_finalization",
    });
    assert.strictEqual(fact.subscriptionId, binding.pendingSubscriptionId);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect.each(["invoice.paid", "invoice.payment_action_required"] as const)(
  "receipt rejection rolls back %s; redelivery accepts it once",
  (event) =>
    Effect.gen(function* () {
      const { db, state, start, deliver, requireAuthentication } = yield* fixture;
      const kind =
        event === "invoice.paid" ? "subscription.activated" : "invoice.attention_required";
      if (event !== "invoice.paid") requireAuthentication();
      state.createResponse = apiError;
      assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
      const rejection = new JazzError({ operation: "update", cause: "receipt rejected" });
      const broken: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: (table, id, changes) =>
                Object.is(table, app.synza_stripe_webhook_event) &&
                "status" in changes &&
                changes.status === "processed"
                  ? Effect.fail(rejection)
                  : tx.update(table, id, changes),
            }),
          ),
      };
      assert.strictEqual(yield* Effect.flip(deliver("evt_retry", event, broken)), rejection);
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.isEmpty(yield* db.all(app.synza_activity_log.where({ kind })));
      assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
      yield* deliver("evt_retry", event);
      const [receipt] = yield* db.all(app.synza_stripe_webhook_event);
      assert.deepInclude(receipt, { attemptCount: 2, status: "processed" });
      assert.lengthOf(yield* db.all(app.synza_entitlement), event === "invoice.paid" ? 1 : 0);
      assert.lengthOf(yield* db.all(app.synza_activity_log.where({ kind })), 1);
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("lost activation verdict reuses the accepted assignment and deductions", () =>
  Effect.gen(function* () {
    const { db, state, start } = yield* fixture;
    const verdict = new JazzError({ operation: "serializableTransaction", cause: "lost" });
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if ((yield* db.all(app.synza_entitlement)).length) return yield* verdict;
            }),
          ),
        ),
    };
    const failure = yield* Effect.flip(start(lost));
    if (failure._tag !== "PaymentAcceptanceUnknown") return assert.fail("Expected a lost verdict");
    assert.strictEqual(Redacted.value(failure.cause), verdict);
    yield* report(db, app, [], usage);
    const [owner] = yield* db.all(app.synza_customer);
    const [assignment] = yield* db.all(app.synza_subscription);
    assert.strictEqual(failure.route, "direct");
    assert.strictEqual(failure.subscriptionId, assignment.id);
    const [consumed] = yield* db.all(app.synza_entitlement);
    assert.deepInclude(assignment, { customerId: owner.id, phase: "accepted" });
    assert.deepInclude(consumed, { subscriptionId: assignment.id, balance: 26n });
    assert.strictEqual((yield* start()).status, "accepted");
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), [assignment]);
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), [consumed]);
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect.each(["not_saved", "unknown"] as const)(
  "keeps Direct payment links after %s persistence",
  (outcome) =>
    Effect.gen(function* () {
      const { db, start, state, metadata, customerId, planVersionId } = yield* fixture;
      const error = new JazzError({
        operation: outcome === "unknown" ? "serializableTransaction" : "update",
        cause: "private failure",
      });
      const broken: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          !state.creates
            ? db.serializableTransaction(body)
            : outcome === "unknown"
              ? db.serializableTransaction(body).pipe(Effect.andThen(Effect.fail(error)))
              : Effect.fail(error),
      };
      const failure = yield* Effect.flip(start(broken));
      if (failure._tag !== "DirectLinksFailed") return assert.fail("Expected DirectLinksFailed");
      assert.strictEqual(failure.subscriptionId, metadata.synza_subscription_id);
      assert.deepStrictEqual(failure.links, {
        stripeSubscriptionId: "sub_go",
        stripeInvoiceId: "in_go",
      });
      assert.strictEqual(failure.outcome, outcome);
      assert.strictEqual(Redacted.value(failure.cause), error);
      assert.notInclude(JSON.stringify(failure), "private failure");
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(binding, {
        pendingSubscriptionId: metadata.synza_subscription_id,
        stripeSubscriptionId: outcome === "unknown" ? "sub_go" : null,
        stripeInvoiceId: outcome === "unknown" ? "in_go" : null,
      });
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.strictEqual((yield* start()).status, "accepted");
      const [assignment] = yield* db.all(app.synza_subscription);
      assert.deepInclude(assignment, {
        id: failure.subscriptionId,
        customerId,
        planVersionId,
        phase: "accepted",
      });
      const [recovered] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(recovered, {
        id: binding.id,
        currentAssignmentId: assignment.id,
        pendingSubscriptionId: null,
        ...failure.links,
      });
      const grants = yield* db.all(app.synza_entitlement);
      assert.lengthOf(grants, 1);
      assert.deepInclude(grants[0], { customerId, subscriptionId: assignment.id, balance: 30n });
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect("retains a verified Subscription when the creation invoice ID is invalid", () =>
  Effect.gen(function* () {
    const { db, customerId, start, subscription, state, metadata } = yield* fixture;
    state.createResponse = () => Response.json({ ...subscription, latest_invoice: "bad id" });
    const error = yield* Effect.flip(start());
    assert.deepInclude(error, { _tag: "InvalidStripeResponse", resourceId: subscription.id });
    const [binding] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(binding, {
      pendingSubscriptionId: metadata.synza_subscription_id,
      stripeSubscriptionId: subscription.id,
      stripeInvoiceId: null,
    });
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    state.listSubscriptions = () => list([]);
    assert.strictEqual((yield* start()).status, "accepted");
    const [recovered] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(recovered, {
      id: binding.id,
      currentAssignmentId: metadata.synza_subscription_id,
      pendingSubscriptionId: null,
      stripeSubscriptionId: subscription.id,
      stripeInvoiceId: "in_go",
    });
    const [assignment] = yield* db.all(app.synza_subscription);
    assert.deepInclude(assignment, {
      id: metadata.synza_subscription_id,
      customerId,
      phase: "accepted",
    });
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[stripe#Operation identity and correlation]]
it.effect(
  "a lost response stays pending until one Subscription matches the original selection",
  () =>
    Effect.gen(function* () {
      const { db, start, state, subscription } = yield* fixture;
      state.createResponse = apiError;
      assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
      const [selection] = yield* db.all(app.synza_subscription);
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.strictEqual(selection.phase, "pending");
      assert.deepInclude(binding, {
        pendingSubscriptionId: selection.id,
        stripeSubscriptionId: null,
        stripeInvoiceId: null,
      });
      for (const reason of ["missing", "ambiguous"] as const) {
        state.listSubscriptions = (query) => {
          if (reason === "missing") return list([]);
          if (!query.has("starting_after")) return list([subscription], true);
          assert.strictEqual(query.get("starting_after"), subscription.id);
          return list([{ ...subscription, id: "sub_duplicate" }]);
        };
        assert.deepInclude(yield* Effect.flip(start()), { _tag: "UnresolvedDirectStart", reason });
        assert.deepStrictEqual(yield* db.all(app.synza_subscription), [selection]);
        assert.deepStrictEqual(yield* db.all(app.synza_stripe_subscription), [binding]);
        assert.isEmpty(yield* db.all(app.synza_entitlement));
      }
      state.listSubscriptions = () => list([subscription]);
      assert.strictEqual((yield* start()).status, "accepted");
      const [accepted] = yield* db.all(app.synza_subscription);
      assert.deepInclude(accepted, { id: selection.id, phase: "accepted" });
      const [linked] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(linked, {
        id: binding.id,
        currentAssignmentId: selection.id,
        stripeSubscriptionId: "sub_go",
        stripeInvoiceId: "in_go",
      });
      const grants = yield* db.all(app.synza_entitlement);
      assert.lengthOf(grants, 1);
      assert.deepInclude(grants[0], {
        subscriptionId: selection.id,
        customerId: selection.customerId,
      });
      assert.strictEqual(state.creates, 1);
    }),
);
