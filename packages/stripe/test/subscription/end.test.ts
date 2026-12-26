import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Predicate, Redacted, Result } from "effect";
import { Jazz, JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import { expect } from "vitest";

import { app } from "#jazz/bindings/jazz.generated.ts";

import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { cancel, subscribe } from "../../../synza/src/subscription/operations.ts";
import { authorityContext, input, setupPlanChange, usage } from "../api/checkout.ts";

const direct = { ...input, forceCheckout: false };
const current = { customerId: "org", planId: "go" };
const free = { customerId: "org", planId: "free" };
const boundary = 2100000000;

// @lat: [[subscription#Resume]]
it.each(["unknown", "cleared"])(
  "keeps an earlier effective cutoff through Resume: %s",
  async (outcome) => {
    const { billing, subscription, item, state, observer, notices, close } =
      await setupPlanChange();
    try {
      item.current_period_end = boundary;
      await billing.subscribe(direct);
      await billing.report(usage);
      await billing.cancel(current);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      const active = app.synza_subscription.where({ endedAt: null });
      const [paid] = await observer.all(active);
      subscription.cancel_at_period_end = false;
      subscription.cancel_at = 200;
      subscription.status = "past_due";
      notices.length = 0;
      if (outcome === "unknown") {
        state.update = async () => Response.json({});
        await expect(billing.resume(current)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      } else expect(await billing.resume(current)).toEqual({ status: "accepted" });
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await observer.all(active)).toEqual([
        {
          ...paid,
          accessEndsAt: outcome === "unknown" ? new Date(200000) : null,
          eligibility: outcome === "unknown" ? "eligible" : "ineligible",
        },
      ]);
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(notices).toEqual(["customer.updated"]);
    } finally {
      await close();
    }
  },
);

// @lat: [[boundaries#Failures and diagnostics]]
it("retains the private Stripe read failure while End is uncertain", async () => {
  const { billing, state, calls, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    state.update = async () => Response.json({});
    await expect(billing.cancel(current)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    state.failSubscription = true;
    calls.length = 0;
    const error = await billing.cancel(current).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(JSON.stringify(error)).not.toContain("sub_one");
    function privateCause(value: unknown) {
      if (!Predicate.hasProperty(value, "cause") || !Redacted.isRedacted(value.cause))
        throw Error("Missing private cause");
      return Redacted.value(value.cause);
    }
    const wrapped = privateCause(error);
    expect(wrapped).toMatchObject({ _tag: "SubscriptionUnknown" });
    const read = privateCause(wrapped);
    expect(read).toMatchObject({
      _tag: "StripeReadFailed",
      resourceId: "sub_one",
      operation: "subscriptions.retrieve",
    });
    expect(privateCause(read)).toMatchObject({ statusCode: 400 });
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it.each(["price", "currency", "mapping"])(
  "accepts an earlier cutoff despite conflicting %s during restoration checks",
  async (field) => {
    const { billing, item, subscription, observer, notices, event, close } =
      await setupPlanChange();
    try {
      item.current_period_end = boundary;
      await billing.subscribe(direct);
      await billing.cancel(current);
      const active = app.synza_subscription.where({ phase: "accepted", endedAt: null });
      const [paid] = await observer.all(active);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      notices.length = 0;
      subscription.cancel_at = 200;
      const [mapping] = await observer.all(
        app.synza_stripe_plan.where({ stripePriceId: "price_go" }),
      );
      if (field === "mapping")
        await observer
          .update(app.synza_stripe_plan, mapping.id, { stripePriceId: "" })
          .wait({ tier: "global" });
      else if (field === "price") item.price.id = "price_other";
      else subscription.currency = "eur";
      const send = () =>
        billing.handler(event("customer.subscription.updated", subscription, "evt_earlier"));
      expect((await send()).ok).toBe(false);
      expect(await observer.all(active)).toEqual([{ ...paid, accessEndsAt: new Date(200000) }]);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(notices).toEqual(["customer.updated"]);
      expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "failed", processedAt: null },
      ]);
      item.price.id = "price_go";
      if (field === "mapping")
        await observer
          .update(app.synza_stripe_plan, mapping.id, { stripePriceId: "price_go" })
          .wait({ tier: "global" });
      subscription.currency = "usd";
      expect((await send()).status).toBe(204);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(notices).toEqual(["customer.updated"]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Cancel and move to Free]]
it("stops access when Free selection discovers an effective cutoff without selecting a successor", async () => {
  const { billing, subscription, observer, calls, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    subscription.cancel_at = 200;
    calls.length = 0;
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(app.synza_subscription.where({ endedAt: null }))).toMatchObject([
      { phase: "accepted", accessEndsAt: new Date(200000) },
    ]);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("keeps the Free reservation when an SDK retry refuses End", async () => {
  const { billing, state, observer, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    let attempts = 0;
    state.update = async () => {
      if (++attempts === 1) return Response.json({ error: { type: "api_error" } }, { status: 500 });
      return Response.json(
        { error: { type: "invalid_request_error", code: "parameter_invalid_empty" } },
        { status: 400 },
      );
    };
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(attempts).toBe(2);
    const pending = await observer.all(app.synza_subscription.where({ phase: "pending" }));
    expect(pending).toMatchObject([{ billingInterval: null }]);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { pendingMutation: expect.stringContaining(pending[0].id) },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("does not dispatch an older Cancel after a competing Cancel was refused", async () => {
  const { billing, state, calls, observer, notices, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    const before = await observer.all(app.synza_subscription);
    const activity = await observer.all(app.synza_activity_log.orderBy("id"));
    calls.length = notices.length = 0;
    state.update = async () =>
      Response.json(
        { error: { type: "invalid_request_error", code: "parameter_invalid_empty" } },
        { status: 400 },
      );
    let competingFailure: unknown;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      await billing.cancel(current).catch((error: unknown) => {
        competingFailure = error;
      });
    };
    await expect(billing.cancel(current)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(competingFailure).toMatchObject({ code: "CONFLICT" });
    expect(calls.filter((call) => call.startsWith("POST "))).toEqual([
      "POST /v1/subscriptions/sub_one",
    ]);
    expect(await observer.all(app.synza_subscription)).toEqual(before);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { pendingMutation: null },
    ]);
    expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(activity);
    expect(notices).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it.each(["new", "scheduled"])(
  "releases only a new Free reservation on refusal: %s",
  async (phase) => {
    const { billing, item, state, subscription, observer, notices, close } =
      await setupPlanChange();
    try {
      item.current_period_end = boundary;
      await billing.subscribe(direct);
      if (phase === "scheduled") {
        await billing.subscribe(free);
        subscription.cancel_at = null;
        subscription.cancel_at_period_end = false;
      }
      const currentRows = () =>
        observer.all(
          app.synza_subscription
            .where({
              phase: { in: ["accepted", "pending", "scheduled"] },
            })
            .orderBy("id"),
        );
      const before = await currentRows();
      const [binding] = await observer.all(app.synza_stripe_subscription);
      const successors = app.synza_subscription.where({
        sourceAssignmentId: binding.currentAssignmentId,
      });
      const attempts: { id: string; phase: string }[][] = [];
      const activity = await observer.all(app.synza_activity_log.orderBy("id"));
      notices.length = 0;
      state.update = async () => {
        attempts.push(await observer.all(successors.select("id", "phase")));
        return Response.json(
          {
            error: { type: "invalid_request_error", code: "parameter_invalid_empty" },
          },
          { status: 400 },
        );
      };
      await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(attempts).toHaveLength(1);
      if (phase === "scheduled") {
        const scheduled = before.find((row) => row.phase === "scheduled");
        expect(attempts[0]).toEqual([{ id: scheduled?.id, phase: "scheduled" }]);
      } else {
        expect(attempts[0]).toMatchObject([{ phase: "pending" }]);
        expect(await observer.all(successors)).toMatchObject([
          { id: attempts[0][0].id, phase: "closed" },
        ]);
      }
      expect(await currentRows()).toEqual(before);
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        { pendingMutation: null },
      ]);
      expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(activity);
      expect(notices).toEqual([]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("excludes competing commands while the creator is dispatching End", async () => {
  const { billing, state, item, calls, close } = await setupPlanChange();
  try {
    item.current_period_end = boundary;
    await billing.subscribe(direct);
    const apply = state.update;
    const outcomes: string[] = [];
    state.update = async (body) => {
      for (const action of ["resume", "cancel"] as const) {
        await billing[action](current).then(
          (result) => outcomes.push(result.status),
          (error) => outcomes.push(error.code),
        );
      }
      return apply(body);
    };
    calls.length = 0;
    expect(await billing.cancel(current)).toEqual({ status: "scheduled" });
    expect(outcomes).toEqual(["OUTCOME_UNKNOWN", "OUTCOME_UNKNOWN"]);
    expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Subscription operations]]
it.effect(
  "recovers the exact Free target after local acceptance fails without another update",
  () =>
    Effect.gen(function* () {
      const { billing, item, subscription, observer, options, calls, event } =
        yield* Effect.acquireRelease(
          Effect.promise(() => setupPlanChange()),
          (fixture) => Effect.promise(fixture.close),
        );
      item.current_period_end = boundary;
      yield* Effect.promise(() => billing.subscribe(direct));
      const db = Jazz.fromDb(observer);
      const rejection = new JazzError({ operation: "insert", cause: "activity rejected" });
      const database: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              insert: (table, values) =>
                Object.is(table, app.synza_activity_log)
                  ? Effect.fail(rejection)
                  : tx.insert(table, values),
            }),
          ),
      };
      const ctx = authorityContext(database, prepareCatalog(options.plans, "usd"), options);
      calls.length = 0;
      const failedAtAcceptance = (yield* Effect.flip(subscribe(ctx, free))) === rejection;
      assert.isTrue(failedAtAcceptance);
      assert.isTrue(subscription.cancel_at_period_end);
      const [target] = yield* db.all(app.synza_subscription.where({ phase: "pending" }));
      const scheduled = app.synza_subscription.where({ phase: "scheduled" }).select("id");
      assert.deepStrictEqual(yield* db.all(scheduled), []);
      assert.deepStrictEqual(yield* Effect.promise(() => billing.subscribe(free)), {
        status: "scheduled",
        paymentUrl: null,
      });
      assert.deepStrictEqual(yield* db.all(scheduled), [{ id: target.id }]);
      subscription.status = "canceled";
      for (const id of ["evt_end", "evt_again"]) {
        assert.strictEqual(
          (yield* Effect.promise(() =>
            billing.handler(event("customer.subscription.deleted", subscription, id)),
          )).status,
          204,
        );
      }
      assert.deepStrictEqual(
        yield* db.all(
          app.synza_subscription.where({ phase: "accepted", endedAt: null }).select("id"),
        ),
        [{ id: target.id }],
      );
      assert.deepStrictEqual((yield* Effect.promise(() => billing.check(usage))).balance, {
        remaining: 10n,
      });
      assert.lengthOf(
        calls.filter((call) => call.startsWith("POST")),
        1,
      );
    }),
);

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("retains verified restriction if Invoice projection rolls back, then completes on retry", async () => {
  const { billing, subscription, invoice, event, observer, notices, close } =
    await setupPlanChange();
  try {
    await billing.subscribe(direct);
    expect((await billing.handler(event("invoice.finalized", invoice, "evt_display"))).ok).toBe(
      true,
    );
    const [original] = await observer.all(app.synza_stripe_invoice);
    await observer
      .update(app.synza_stripe_invoice, original.id, {
        synzaCustomerId: "00000000-0000-4000-8000-000000000001",
      })
      .wait({ tier: "global" });
    subscription.status = "paused";
    notices.length = 0;
    const send = () => billing.handler(event("invoice.paid", invoice, "evt_conflict"));
    expect((await send()).ok).toBe(false);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(notices).toEqual(["customer.updated"]);
    await observer
      .update(app.synza_stripe_invoice, original.id, {
        synzaCustomerId: original.synzaCustomerId,
      })
      .wait({ tier: "global" });
    expect((await send()).status).toBe(204);
    expect(
      await observer.all(app.synza_stripe_webhook_event.where({ stripeEventId: "evt_conflict" })),
    ).toMatchObject([{ status: "processed", attemptCount: 2 }]);
    expect(notices).toEqual(["customer.updated"]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Subscription operations]]
it("clears explicit cancellation and refuses Schedule-controlled updates", async () => {
  const { billing, subscription, event, calls, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    subscription.cancel_at = boundary;
    expect(
      (await billing.handler(event("customer.subscription.updated", subscription))).status,
    ).toBe(204);
    await billing.resume(current);
    expect(subscription.cancel_at).toBeNull();
    Object.assign(subscription, { schedule: "sub_sched_external" });
    calls.length = 0;
    await expect(billing.cancel(current)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it("confirms End once, schedules an exact Free target and clears both without refilling", async () => {
  const { billing, item, observer, calls, notices, close } = await setupPlanChange();
  try {
    item.current_period_end = boundary;
    await billing.subscribe(direct);
    await billing.report(usage);
    const grants = await observer.all(app.synza_entitlement.orderBy("id"));
    calls.length = notices.length = 0;
    expect(await billing.resume(current)).toEqual({ status: "accepted" });
    expect(calls).toEqual([]);
    expect(await billing.cancel(current)).toEqual({ status: "scheduled" });
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: new Date(boundary * 1000) },
    ]);
    expect(await billing.subscribe(free)).toEqual({ status: "scheduled", paymentUrl: null });
    await billing.cancel(current);
    await billing.subscribe(free);
    const summary = await billing.getCustomer({ id: "org" });
    expect(summary?.subscriptions).toContainEqual(
      expect.objectContaining({
        planId: "free",
        phase: "scheduled",
        scheduledFor: new Date(boundary * 1000),
      }),
    );
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual(["POST /v1/subscriptions/sub_one"]);
    expect(await billing.resume(current)).toEqual({ status: "accepted" });
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: null },
    ]);
    expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).toEqual(Array(3).fill("customer.updated"));
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("retains explicit Free through a lost End response and termination before confirmation", async () => {
  const { billing, item, subscription, state, observer, calls, event, close } =
    await setupPlanChange();
  try {
    item.current_period_end = boundary;
    await billing.subscribe(direct);
    const update = state.update;
    state.update = async (body) => {
      await update(body);
      return Response.json({ object: "subscription" });
    };
    calls.length = 0;
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    const [pending] = await observer.all(app.synza_subscription.where({ phase: "pending" }));
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: null },
    ]);
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.end_scheduled" })),
    ).toEqual([]);
    subscription.status = "canceled";
    expect(
      (await billing.handler(event("customer.subscription.deleted", subscription))).status,
    ).toBe(204);
    expect(
      await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
    ).toMatchObject([{ id: pending.id }]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each(["cancel", "resume"] as const)(
  "does not execute the opposite of uncertain %s",
  async (action) => {
    const { billing, item, state, calls, close } = await setupPlanChange();
    try {
      item.current_period_end = boundary;
      await billing.subscribe(direct);
      if (action === "resume") await billing.cancel(current);
      state.update = async () => Response.json({});
      calls.length = 0;
      await expect(billing[action](current)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      await expect(
        billing[action === "cancel" ? "resume" : "cancel"](current),
      ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      await expect(billing[action](current)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    } finally {
      await close();
    }
  },
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("does not restore from active after an intervening past_due confirmation", async () => {
  const { billing, state, subscription, event, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    const send = (id: string) =>
      billing.handler(event("customer.subscription.updated", subscription, id));
    subscription.status = "unpaid";
    expect((await send("evt_stop")).ok).toBe(true);
    subscription.status = "active";
    let newer;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      subscription.status = "past_due";
      newer = (await send("evt_new")).status;
    };
    expect((await send("evt_old")).ok).toBe(false);
    expect(newer).toBe(204);
    expect((await send("evt_old")).status).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Renewal and payment failure]]
it.each(["cancel", "free"])(
  "notifies once for restriction and confirmed End through %s",
  async (action) => {
    const { billing, subscription, item, notices, events, close } = await setupPlanChange();
    try {
      item.current_period_end = boundary;
      await billing.subscribe(direct);
      subscription.status = "unpaid";
      events.length = notices.length = 0;
      const result =
        action === "cancel" ? await billing.cancel(current) : await billing.subscribe(free);
      expect(result.status).toBe("scheduled");
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(notices).toEqual(["customer.updated"]);
      // @lat: [[activity#Activity inspection]]
      const restriction = {
        name: "subscription.eligibility_changed",
        payload: { previousEligibility: "eligible", eligibility: "ineligible" },
      };
      const endsAt = new Date(boundary * 1000);
      const history = await billing.listActivity({ customerId: "org" });
      expect(history.data.filter((row) => row.name === restriction.name)).toMatchObject([
        restriction,
      ]);
      expect(history.data.filter((row) => row.name === "subscription.end_scheduled")).toMatchObject(
        [{ payload: { effectiveAt: endsAt, assignment: { planId: "go" } } }],
      );
      // @lat: [[webhook#Handler execution]]
      expect(events).toMatchObject([
        { name: "customer.updated" },
        restriction,
        { name: "subscription.end_scheduled", payload: { endsAt } },
        ...(action === "free"
          ? [{ name: "subscription.change_scheduled", payload: { target: { planId: "free" } } }]
          : []),
      ]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Renewal and payment failure]]
it("keeps a verified restriction when Cancel receives no usable response", async () => {
  const { billing, subscription, state, notices, events, close } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    subscription.status = "unpaid";
    let duringDispatch: string[] | undefined;
    state.update = async () => {
      duringDispatch = events.map((event) => event.name);
      return Response.json({});
    };
    events.length = notices.length = 0;
    await expect(billing.cancel(current)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(duringDispatch).toEqual([]);
    expect(events.map((event) => event.name)).toEqual([
      "customer.updated",
      "subscription.eligibility_changed",
    ]);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(notices).toEqual(["customer.updated"]);
  } finally {
    await close();
  }
});

// @lat: [[webhook#Handler execution]]
it.effect("reports a confirmed restriction after Cancel defects without losing the defect", () =>
  Effect.gen(function* () {
    const { billing, client, subscription, observer, options } = yield* Effect.acquireRelease(
      Effect.promise(() => setupPlanChange()),
      (fixture) => Effect.promise(fixture.close),
    );
    yield* Effect.promise(() => billing.subscribe(direct));
    subscription.status = "unpaid";
    const defect = new TypeError("unexpected SDK failure");
    const order: string[] = [];
    client.subscriptions.update = () => {
      order.push("update");
      throw defect;
    };
    const ctx = authorityContext(
      Jazz.fromDb(observer),
      prepareCatalog(options.plans, "usd"),
      options,
    );
    ctx.on = {
      "customer.updated": ({ payload }) => {
        order.push(payload.customerId);
      },
    };
    const exit = yield* Effect.exit(cancel(ctx, current));
    assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect);
    assert.isFalse((yield* Effect.promise(() => billing.check(usage))).allowed);
    assert.deepStrictEqual(order, ["update", "org"]);
  }),
);

// @lat: [[webhook#Handler execution]]
it.effect("interrupts Cancel during the dependent update without undoing the restriction", () =>
  Effect.gen(function* () {
    const { billing, state, subscription, observer, options } = yield* Effect.acquireRelease(
      Effect.promise(() => setupPlanChange()),
      (fixture) => Effect.promise(fixture.close),
    );
    yield* Effect.promise(() => billing.subscribe(direct));
    subscription.status = "unpaid";
    const entered = yield* Deferred.make<(response: Response) => void>();
    state.update = () =>
      new Promise((resolve) => {
        Deferred.doneUnsafe(entered, Effect.succeed(resolve));
      });
    const ctx = authorityContext(
      Jazz.fromDb(observer),
      prepareCatalog(options.plans, "usd"),
      options,
    );
    const notices: string[] = [];
    ctx.on = {
      "*": ({ event }) => {
        notices.push(event.name);
      },
    };
    const worker = yield* Effect.forkChild(cancel(ctx, current));
    const release = yield* Deferred.await(entered);
    assert.isEmpty(notices);
    yield* Fiber.interrupt(worker);
    release(Response.json(subscription));
    const exit = yield* Fiber.await(worker);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isFalse((yield* Effect.promise(() => billing.check(usage))).allowed);
  }),
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.effect.each(["standalone", "linked"])(
  "preserves %s attribution, receipt and restriction failures together",
  (path) =>
    Effect.gen(function* () {
      const { billing, subscription, invoice, event, observer, options } =
        yield* Effect.acquireRelease(
          Effect.promise(() => setupPlanChange()),
          (fixture) => Effect.promise(fixture.close),
        );
      const db = Jazz.fromDb(observer);
      yield* Effect.promise(() => billing.subscribe(direct));
      if (path === "linked") {
        const response = yield* Effect.promise(() =>
          billing.handler(event("invoice.finalized", invoice)),
        );
        assert.strictEqual(response.status, 204);
        const rows = app.synza_stripe_invoice;
        const [{ id: _id, ...copy }] = yield* db.all(rows);
        yield* db.serializableTransaction((tx) => tx.insert(rows, copy));
      }
      subscription.status = "unpaid";
      const receipt = new JazzError({ operation: "insert", cause: "receipt rejected" });
      const restriction = new JazzError({ operation: "update", cause: "restriction rejected" });
      let rejected = false;
      const database: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              insert: (table, values) => {
                if (!Object.is(table, app.synza_stripe_webhook_event))
                  return tx.insert(table, values);
                rejected = true;
                return Effect.fail(receipt);
              },
              update: (table, id, values) =>
                rejected ? Effect.fail(restriction) : tx.update(table, id, values),
            }),
          ),
      };
      const provider = options.provider.connect(
        database,
        app,
        prepareCatalog(options.plans, "usd"),
      );
      const send = () =>
        event("invoice.payment_failed", {
          ...invoice,
          status: "open",
          ...(path === "standalone" ? { parent: null, billing_reason: "manual" } : {}),
        });
      const result = yield* Effect.exit(
        provider.webhook(send(), () => Effect.die("Unexpected notice")),
      );
      if (Exit.isSuccess(result)) return assert.fail("Expected attribution failure");
      assert.lengthOf(result.cause.reasons, 3);
      const errors = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
      assert.strictEqual(
        errors[0]._tag,
        path === "linked" ? "InvoiceOwnerConflict" : "UnhandledWebhook",
      );
      assert.strictEqual(errors[1], receipt);
      assert.strictEqual(errors[2], restriction);
      assert.isEmpty(
        yield* db.all(
          app.synza_stripe_webhook_event.where({ eventType: "invoice.payment_failed" }),
        ),
      );
      assert.isTrue((yield* Effect.promise(() => billing.check(usage))).allowed);
      assert.isFalse((yield* Effect.promise(() => billing.handler(send()))).ok);
      assert.isFalse((yield* Effect.promise(() => billing.check(usage))).allowed);
    }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("restricts independently of conflicting Invoice attribution and retries only remaining work", async () => {
  const { billing, subscription, invoice, event, observer, notices, close } =
    await setupPlanChange();
  try {
    await billing.subscribe(direct);
    subscription.status = "unpaid";
    notices.length = 0;
    const send = () =>
      billing.handler(
        event("invoice.payment_failed", { ...invoice, id: "in_other", status: "open" }),
      );
    expect((await send()).ok).toBe(false);
    expect((await send()).ok).toBe(false);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", attemptCount: 2, processedAt: null },
    ]);
    expect(await observer.all(app.synza_stripe_invoice)).toEqual([]);
    expect(notices).toEqual(["customer.updated"]);
  } finally {
    await close();
  }
});
