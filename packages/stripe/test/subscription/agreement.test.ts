import { assert, it } from "@effect/vitest";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { Jazz } from "jazz-tools/effect";
import { expect } from "vitest";

import { plan } from "synza/catalog";
import { acceptEnd, acceptAgreement, admitEnd, billingTransaction } from "synza/provider";
import type { AgreementFacts } from "synza/provider";

import { app } from "#jazz/bindings/jazz.generated.ts";

import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { subscribe } from "../../../synza/src/subscription/operations.ts";
import { free, freeSelectionContext } from "../../../synza/test/customer/free.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { accepted, input, setupPlanChange, usage } from "../api/checkout.ts";

const direct = { ...input, forceCheckout: false };

const startPaid = Effect.gen(function* () {
  const { billing, observer } = yield* Effect.acquireRelease(
    Effect.promise(() => setupPlanChange()),
    ({ close }) => Effect.promise(close),
  );
  assert.deepStrictEqual(yield* Effect.promise(() => billing.subscribe(direct)), accepted);
  const db = Jazz.fromDb(observer);
  const [paid] = yield* db.all(app.synza_subscription.where({ endedAt: null }));
  assert.isNotNull(paid.activatedAt);
  // Align Core's test clock with the assignment created by the Promise API.
  yield* TestClock.adjust(paid.activatedAt.getTime());
  const accept = (
    facts: Omit<AgreementFacts, "synzaCustomerId" | "assignmentId">,
    catalog = prepareCatalog([free], "usd"),
  ) =>
    db.serializableTransaction((tx) =>
      acceptAgreement({ tables: app, catalog }, tx, {
        synzaCustomerId: paid.synzaCustomerId,
        assignmentId: paid.id,
        ...facts,
      }),
    );
  const check = Effect.promise(() => billing.check(usage));
  const report = Effect.promise(() => billing.report(usage));
  return { paid, db, accept, check, report };
});

// @lat: [[webhook#Commercial occurrences]]
it.effect("clears a paid selection even when its Plan relation is missing", () =>
  Effect.gen(function* () {
    const { paid, db, accept } = yield* startPaid;
    const grants = db.all(app.synza_entitlement.orderBy("id"));
    const before = yield* grants;
    const [version] = yield* db.all(app.synza_plan_version.where({ planId: "plus" }));
    const boundaryAt = new Date(4_000_000_000_000);
    const target = yield* db.insert(app.synza_subscription, {
      synzaCustomerId: paid.synzaCustomerId,
      sourceAssignmentId: paid.id,
      planVersionId: version.id,
      phase: "scheduled",
      timing: "periodEnd",
      billingInterval: "month",
      billingIntervalCount: 3,
      boundaryAt,
    });
    yield* db.delete(app.synza_plan_version, version.id);
    const result = yield* accept({ clearChangeId: target.id });
    assert.lengthOf(result.occurrences, 1);
    const [cleared] = result.occurrences;
    if (cleared.name !== "subscription.intent_cleared") assert.fail(cleared.name);
    assert.deepInclude(cleared.payload.target, {
      subscriptionId: target.id,
      planId: null,
      planVersionId: version.id,
    });
    assert.deepStrictEqual(cleared.payload.scheduledFor, boundaryAt);
    const [closed] = yield* db.all(app.synza_subscription.where({ id: target.id }));
    assert.strictEqual(closed.phase, "closed");
    assert.deepStrictEqual(yield* grants, before);
  }),
);

// @lat: [[subscription#Subscription command decisions]]
it.effect(
  "admits a Resume no-op only for the current paid source without unresolved End work",
  () =>
    Effect.gen(function* () {
      const { paid } = yield* startPaid;
      const request = {
        source: paid,
        action: "resume",
      } as const;
      assert.strictEqual(yield* admitEnd(request, paid, undefined), "noop");
      assert.strictEqual(yield* admitEnd(request, paid, "resume"), "verify");
      assert.strictEqual(
        (yield* Effect.flip(admitEnd(request, paid, "cancel")))._tag,
        "SubscriptionUnknown",
      );
      assert.strictEqual(
        yield* admitEnd({ ...request, action: "cancel" }, paid, undefined),
        "verify",
      );
      assert.strictEqual(
        yield* admitEnd(request, { ...paid, accessEndsAt: new Date(200_000) }, undefined),
        "verify",
      );
      const stale = { ...request, source: { ...paid, id: "different" } };
      assert.strictEqual(
        (yield* Effect.flip(admitEnd(stale, paid, undefined)))._tag,
        "SubscriptionConflict",
      );
    }),
);

// @lat: [[subscription#Cancel and move to Free]]
it.effect(
  "accepts the requested Free version at a verified End and rejects mismatched confirmation",
  () =>
    Effect.gen(function* () {
      const { paid, db, accept } = yield* startPaid;
      const catalog = prepareCatalog([free], "usd");
      const [version] = yield* db.all(app.synza_plan_version.where({ planId: free.id }));
      const cutoff = new Date(4_000_000_000_000);
      yield* accept({ cutoff });
      const request = {
        source: paid,
        action: "cancel",
        freeVersionId: version.id,
      } as const;
      const confirm = (freeVersionId: string, confirmFreeId?: string) =>
        db.serializableTransaction((tx) =>
          acceptEnd(
            { tables: app, catalog },
            tx,
            { ...request, freeVersionId },
            { cutoff },
            undefined,
            confirmFreeId,
          ),
        );
      const result = yield* confirm(version.id);
      assert.strictEqual(result.outcome, "scheduled");
      assert.lengthOf(result.occurrences, 1);
      assert.strictEqual(result.occurrences[0].name, "subscription.change_scheduled");
      assert.strictEqual(result.occurrences[0].payload.synzaCustomerId, paid.synzaCustomerId);
      const scheduled = db.all(app.synza_subscription.where({ phase: "scheduled" }));
      const [target] = yield* scheduled;
      assert.strictEqual(target.planVersionId, version.id);
      assert.strictEqual(target.sourceAssignmentId, paid.id);
      assert.deepStrictEqual(target.boundaryAt, cutoff);
      const activity = yield* db.all(app.synza_activity_log.orderBy("id"));
      assert.strictEqual(
        (yield* Effect.flip(confirm(paid.planVersionId, target.id)))._tag,
        "SubscriptionUnknown",
      );
      assert.deepStrictEqual(yield* confirm(version.id, target.id), {
        outcome: "scheduled",
        occurrences: [],
      });
      assert.deepStrictEqual(yield* scheduled, [target]);
      assert.deepStrictEqual(yield* db.all(app.synza_activity_log.orderBy("id")), activity);
    }),
);

// @lat: [[allowance#Atomic acceptance]]
// @lat: [[subscription#Cancel and move to Free]]
it.effect.each([false, true])(
  "decides Free selection and paid access at one instant per attempt (conflict: %s)",
  (conflict) =>
    Effect.gen(function* () {
      const { paid, db, accept } = yield* startPaid;
      const [version] = yield* db.all(app.synza_plan_version.where({ planId: free.id }));
      const cutoff = new Date(4_000_000_000_000);
      const moved = new Date(cutoff.getTime() + 1000);
      yield* accept({ cutoff });
      const writer = conflict
        ? beforeFirstCommit(db, Effect.asVoid(accept({ condition: "restricted" })))
        : db;
      const clock = yield* Clock.Clock;
      let instant = cutoff.getTime() - 1;
      const tick = () => instant++;
      const advancing: Clock.Clock = {
        currentTimeMillis: Effect.sync(tick),
        currentTimeMillisUnsafe: tick,
        currentTimeNanos: Effect.sync(() => BigInt(tick()) * 1_000_000n),
        currentTimeNanosUnsafe: () => BigInt(tick()) * 1_000_000n,
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) => clock.sleep(duration),
      };
      const result = yield* billingTransaction(writer, (tx) =>
        acceptEnd(
          { tables: app, catalog: prepareCatalog([free], "usd") },
          tx,
          {
            source: { ...paid, accessEndsAt: cutoff },
            action: "cancel",
            freeVersionId: version.id,
          },
          { cutoff: moved },
        ).pipe(Effect.provideService(Clock.Clock, advancing)),
      );
      assert.strictEqual(result.outcome, conflict ? "refused" : "scheduled");
      assert.deepStrictEqual(yield* db.all(app.synza_subscription.where({ id: paid.id })), [
        { ...paid, accessEndsAt: moved, eligibility: conflict ? "ineligible" : "eligible" },
      ]);
      const successors = yield* db.all(
        app.synza_subscription.where({ sourceAssignmentId: paid.id }),
      );
      assert.lengthOf(successors, conflict ? 0 : 1);
      if (!conflict)
        assert.deepInclude(successors[0], {
          phase: "scheduled",
          planVersionId: version.id,
          boundaryAt: moved,
        });
    }),
);

// @lat: [[subscription#Resume]]
it.effect.each([null, new Date(4_000_000_000_000)])(
  "requires verified eligibility after moving a past cutoff to %s",
  (cutoff) =>
    Effect.gen(function* () {
      const { paid, db, accept, check, report } = yield* startPaid;
      yield* report;
      const grants = yield* db.all(app.synza_entitlement.orderBy("id"));
      yield* accept({ cutoff: new Date(200_000) });
      yield* accept({ cutoff });
      assert.deepStrictEqual(yield* db.all(app.synza_subscription.where({ endedAt: null })), [
        { ...paid, accessEndsAt: cutoff, eligibility: "ineligible" },
      ]);
      assert.isFalse((yield* check).allowed);
      yield* accept({ condition: "active" });
      assert.deepStrictEqual((yield* check).balance, { remaining: 99n });
      assert.deepStrictEqual(yield* db.all(app.synza_entitlement.orderBy("id")), grants);
    }),
);

// @lat: [[customer#Free defaults]]
it.effect.each([free.id, "side"])(
  "checks the logical Plan before fallback with %s in another Group",
  (planId) =>
    Effect.gen(function* () {
      const { paid, db, accept, check } = yield* startPaid;
      const other = prepareCatalog([plan({ id: planId, group: "other" })], "usd");
      yield* acceptVersion(db, app, other.entries[0], "usd");
      yield* subscribe(freeSelectionContext(db, app, other), {
        customerId: "org",
        planId,
      });
      const current = db.all(app.synza_subscription.where({ endedAt: null }));
      const preserved = (yield* current).filter((row) => row.id !== paid.id);
      assert.lengthOf(preserved, 1);
      const grants = yield* db.all(app.synza_entitlement.orderBy("id"));
      yield* accept({ terminated: true });
      const after = yield* current;
      if (planId !== free.id) {
        assert.lengthOf(after, 2);
        assert.deepInclude(after, preserved[0]);
        assert.deepStrictEqual((yield* check).balance, { remaining: 10n });
        return;
      }
      assert.deepStrictEqual(after, preserved);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlement.orderBy("id")), grants);
      assert.isFalse((yield* check).allowed);
    }),
);

// @lat: [[subscription#Cancel and move to Free]]
it.effect(
  "keeps the selected Free version after withdrawal of another request and catalog removal",
  () =>
    Effect.gen(function* () {
      const { paid, db, accept, report, check } = yield* startPaid;
      yield* report;
      const grants = db.all(app.synza_entitlement.orderBy("id"));
      const history = yield* grants;
      const [version] = yield* db.all(app.synza_plan_version.where({ planId: free.id }));
      const other = prepareCatalog([plan({ id: "other", group: "base" })], "usd");
      const alternative = yield* acceptVersion(db, app, other.entries[0], "usd");
      const reserve = (planVersionId: string) =>
        db.serializableTransaction((tx) =>
          tx.insert(app.synza_subscription, {
            synzaCustomerId: paid.synzaCustomerId,
            sourceAssignmentId: paid.id,
            planVersionId,
            phase: "pending",
            timing: "periodEnd",
          }),
        );
      const selected = yield* reserve(version.id);
      const original = new Date(4_000_000_000_000);
      yield* accept({ cutoff: original, confirmFreeId: selected.id });
      // @lat: [[activity#Activity records]]
      const sourceEvents = db.all(
        app.synza_activity_log.where({ subscriptionId: paid.id }).orderBy("id"),
      );
      const beforeMove = yield* sourceEvents;
      const selection = beforeMove.filter((row) => row.kind === "subscription.change_scheduled");
      assert.lengthOf(selection, 1);
      assert.deepInclude(selection[0], {
        planVersionId: paid.planVersionId,
        effectiveAt: original,
        details: { targetAssignmentId: selected.id, targetPlanVersionId: version.id },
      });
      const ends = beforeMove.filter((row) => row.kind === "subscription.end_scheduled");
      assert.lengthOf(ends, 1);
      assert.deepStrictEqual(ends[0].effectiveAt, original);
      const rejected = yield* reserve(alternative.planVersionId);
      yield* accept({ withdrawFreeId: rejected.id });
      const cutoff = new Date(3_900_000_000_000);
      yield* accept({ cutoff });
      assert.deepStrictEqual(yield* accept({ cutoff }), { occurrences: [] });
      const afterMove = yield* sourceEvents;
      for (const row of beforeMove) assert.deepInclude(afterMove, row);
      assert.lengthOf(afterMove, beforeMove.length + 1);
      assert.deepInclude(
        afterMove.find((row) => row.effectiveAt?.getTime() === cutoff.getTime()),
        {
          kind: "subscription.end_scheduled",
          planVersionId: paid.planVersionId,
          details: { cutoff: cutoff.toISOString() },
        },
      );
      const scheduled = yield* db.all(app.synza_subscription.where({ phase: "scheduled" }));
      assert.lengthOf(scheduled, 1);
      assert.deepInclude(scheduled[0], { id: selected.id, boundaryAt: cutoff });
      assert.deepStrictEqual(yield* grants, history);
      assert.deepStrictEqual((yield* check).balance, { remaining: 99n });
      yield* accept({ terminated: true }, other);
      assert.deepStrictEqual((yield* check).balance, { remaining: 10n });
      yield* report;
      assert.deepStrictEqual(yield* accept({ condition: "active", cutoff: null }), {
        occurrences: [],
      });
      const current = yield* db.all(
        app.synza_subscription.where({ phase: "accepted", endedAt: null }),
      );
      assert.lengthOf(current, 1);
      assert.deepInclude(current[0], { id: selected.id, planVersionId: version.id });
      assert.deepStrictEqual(yield* db.all(app.synza_subscription.where({ id: paid.id })), [
        { ...paid, accessEndsAt: cutoff, endedAt: current[0].activatedAt },
      ]);
      const after = yield* grants;
      assert.deepStrictEqual(
        after.filter((row) => row.subscriptionId !== selected.id),
        history,
      );
      const fresh = after.filter((row) => row.subscriptionId === selected.id);
      assert.lengthOf(fresh, 1);
      assert.deepInclude(fresh[0], {
        synzaFeatureId: history.find((row) => row.subscriptionId === paid.id)?.synzaFeatureId,
        limit: 10n,
        balance: 9n,
      });
      assert.deepStrictEqual((yield* check).balance, { remaining: 9n });
      const activity = yield* db.all(app.synza_activity_log.where({ subscriptionId: selected.id }));
      assert.lengthOf(activity, 1);
      assert.strictEqual(activity[0].kind, "subscription.replaced");
      assert.strictEqual(activity[0].details.sourceAssignmentId, paid.id);
      assert.deepStrictEqual(activity[0].details.sourcePlanVersionId, paid.planVersionId);
      assert.deepStrictEqual(yield* sourceEvents, afterMove);
    }),
);

// @lat: [[subscription#Renewal and payment failure]]
it("preserves grants through renewal, restriction, recovery and verified restoration", async () => {
  const { billing, observer, subscription, item, event, close, notices } = await setupPlanChange();
  try {
    expect(await billing.subscribe(direct)).toEqual(accepted);
    await billing.report(usage);
    const grants = await observer.all(app.synza_entitlement.orderBy("id"));
    const [paid] = await observer.all(app.synza_subscription.where({ endedAt: null }));
    notices.length = 0;
    const update = async (status: string, id: string) => {
      subscription.status = status;
      const response = await billing.handler(
        event("customer.subscription.updated", subscription, id),
      );
      expect(response.status).toBe(204);
    };
    item.current_period_start = 200;
    item.current_period_end = 300;
    await update("active", "evt_renewal");
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { currentPeriodStartAt: new Date(200_000), currentPeriodEndAt: new Date(300_000) },
    ]);
    await update("past_due", "evt_recovery");
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    await update("unpaid", "evt_restrict");
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await billing.report(usage)).toEqual({ success: false, consumed: 0n });
    await update("past_due", "evt_retry");
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(app.synza_subscription.where({ endedAt: null }))).toEqual([
      { ...paid, eligibility: "ineligible" },
    ]);
    expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
    expect(notices).toEqual(["customer.updated"]);
    await update("active", "evt_restore");
    await update("active", "evt_repeat");
    expect(await observer.all(app.synza_subscription.where({ endedAt: null }))).toEqual([paid]);
    expect(notices).toEqual(["customer.updated", "customer.updated"]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
    const transitions = await observer.all(
      app.synza_activity_log.where({ kind: "subscription.eligibility_changed" }),
    );
    expect(transitions).toHaveLength(2);
    for (const [previousEligibility, eligibility] of [
      ["eligible", "ineligible"],
      ["ineligible", "eligible"],
    ])
      expect(transitions).toContainEqual(
        expect.objectContaining({
          subscriptionId: paid.id,
          planVersionId: paid.planVersionId,
          details: { previousEligibility, eligibility },
        }),
      );
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it.each(["active", "trialing"])(
  "restores %s only after checking all item pages",
  async (status) => {
    const { billing, observer, subscription, item, state, event, calls, close } =
      await setupPlanChange();
    try {
      expect(await billing.subscribe(direct)).toEqual(accepted);
      await billing.report(usage);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      const send = (id: string) =>
        billing.handler(event("customer.subscription.updated", subscription, id));
      subscription.status = "paused";
      expect((await send("evt_pause")).status).toBe(204);
      subscription.status = status;
      const other = { ...item, id: "si_other", price: { id: "price_other" } };
      subscription.items = { ...subscription.items, data: [other], has_more: true };
      // @lat: [[webhookProcessing#Failure and continuation]]
      const receipt = app.synza_stripe_webhook_event.where({ stripeEventId: "evt_restore" });
      for (const page of [
        [],
        [item, item],
        [{ ...item, quantity: 2 }],
        [{ ...item, price: other.price }],
      ]) {
        state.moreItems = page;
        expect((await send("evt_restore")).ok).toBe(false);
        expect(await observer.all(receipt)).toMatchObject([
          { status: "failed", lastFailureCode: "INVALID_EVIDENCE" },
        ]);
        expect((await billing.check(usage)).allowed).toBe(false);
      }
      subscription.items.data = [item];
      state.failItems = true;
      subscription.cancel_at = 200;
      expect((await send("evt_restore")).ok).toBe(false);
      expect(await observer.all(receipt)).toMatchObject([
        { status: "failed", lastFailureCode: "PROVIDER_READ" },
      ]);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await observer.all(app.synza_subscription.where({ endedAt: null }))).toMatchObject([
        { eligibility: "ineligible", accessEndsAt: new Date(200_000) },
      ]);
      subscription.cancel_at = null;
      state.failItems = false;
      subscription.items.data = [other];
      state.moreItems = [item];
      calls.length = 0;
      expect((await send("evt_restore")).status).toBe(204);
      expect(calls).toEqual(["GET /v1/subscriptions/sub_one", "GET /v1/subscription_items"]);
      expect(state.itemPage.get("subscription")).toBe(subscription.id);
      expect(state.itemPage.get("starting_after")).toBe(other.id);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Resume]]
it.each([null, 4_000_000_000])(
  "keeps access stopped when recovery changes an effective cutoff to %s",
  async (cutoff) => {
    const { billing, subscription, event, close } = await setupPlanChange();
    try {
      expect(await billing.subscribe(direct)).toEqual(accepted);
      const send = (id: string) =>
        billing.handler(event("customer.subscription.updated", subscription, id));
      subscription.cancel_at = 200;
      expect((await send("evt_end")).status).toBe(204);
      expect((await billing.check(usage)).allowed).toBe(false);
      subscription.status = "past_due";
      subscription.cancel_at = cutoff;
      expect((await send("evt_move")).status).toBe(204);
      expect((await billing.check(usage)).allowed).toBe(false);
      subscription.status = "active";
      expect((await send("evt_restore")).status).toBe(204);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Cancel and move to Free]]
it("activates a Fresh default once and keeps it after late paid evidence", async () => {
  const { billing, observer, subscription, event, events, close } = await setupPlanChange();
  try {
    await billing.report(usage);
    expect(await billing.subscribe(direct)).toEqual(accepted);
    const late = structuredClone(subscription);
    events.length = 0;
    subscription.status = "canceled";
    expect(
      (await billing.handler(event("customer.subscription.deleted", subscription))).status,
    ).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    await billing.report(usage);
    const assignments = await observer.all(app.synza_subscription.orderBy("id"));
    expect(assignments).toHaveLength(3);
    expect(assignments.filter((row) => !row.endedAt)).toMatchObject([{ billingInterval: null }]);
    expect((await billing.handler(event("customer.subscription.updated", late))).status).toBe(204);
    expect(await observer.all(app.synza_subscription.orderBy("id"))).toEqual(assignments);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    // @lat: [[webhook#Commercial occurrences]]
    expect(events).toMatchObject([
      { name: "customer.updated" },
      {
        name: "subscription.ended",
        payload: { assignment: { planId: "go" }, reason: "terminated" },
      },
      { name: "subscription.activated", payload: { assignment: { planId: "free" } } },
    ]);
    // @lat: [[activity#Activity inspection]]
    const ended = await billing.listActivity({ customerId: "org", kind: "subscription.ended" });
    expect(ended.data).toMatchObject([
      {
        payload: { assignment: { planId: "go" }, reason: "terminated" },
      },
    ]);
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.ended" })),
    ).toHaveLength(1);
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.activated" })),
    ).toHaveLength(2);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("keeps an explicit cutoff when the bound item cannot be retrieved", async () => {
  const { billing, observer, subscription, item, state, event, close } = await setupPlanChange();
  try {
    expect(await billing.subscribe(direct)).toEqual(accepted);
    subscription.items = {
      ...subscription.items,
      data: [{ ...item, id: "si_other" }],
      has_more: true,
    };
    subscription.cancel_at = 200;
    state.failItems = true;
    expect((await billing.handler(event("customer.subscription.updated", subscription))).ok).toBe(
      false,
    );
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(app.synza_subscription.where({ endedAt: null }))).toMatchObject([
      { accessEndsAt: new Date(200_000) },
    ]);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", lastFailureCode: "PROVIDER_READ" },
    ]);
  } finally {
    await close();
  }
});
