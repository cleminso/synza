/* Select a Plan and continue only the payment bound to the original agreement. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { commands } from "#api/commands.ts";
import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations } from "#api/destinations.ts";
import { defineEndpoint } from "#api/http.ts";
import { notifyCustomer } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import {
  comparePrices,
  InvalidOfferSelection,
  isFreeVersion,
  matchesSelection,
  resolveCycle,
  resolveOffer,
  OfferUnavailable,
} from "#catalog/offers.ts";
import { findMatchingVersion } from "#catalog/versions.ts";
import { MissingCustomer } from "#customer/read.ts";
import type { Observations } from "#customer/subscriptions.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import { PaymentRequired } from "#purchase/contracts.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SubscriptionOperations } from "#setup/provider.ts";

import { activateFree, acceptStart } from "./activation.ts";
import type { ChangeRequest } from "./change.ts";
import { readCommand, readRequest } from "./contracts.ts";
import type { SubscribeInput } from "./contracts.ts";
import { SubscriptionUnknown } from "./end.ts";
import { originalTerms, SubscriptionConflict } from "./start.ts";
import type { PaidSelection, StartProvider, StartRoute, StartState } from "./start.ts";

export const subscribe = Object.assign(
  defineOperation(readCommand)(
    Effect.fn("subscribe")(function* <A, E>(ctx: Context<A, E>, input: SubscribeInput) {
      const destinations = yield* approveCheckout(ctx.destinations, input);
      return yield* selectPlan(ctx, input, destinations);
    }),
  ),
  defineEndpoint({
    command: commands.subscribe,
    input: readRequest,
    execute: (ctx, input, { caller, destinations }) =>
      selectPlan(
        ctx,
        input,
        destinations,
        caller.customer.id,
        caller.authorizeCancel,
        caller.authorizeResume,
      ),
  }),
);

// @lat: [[subscription#New subscriptions#Activation]]
const selectPlan = Effect.fnUntraced(function* <A, E, F = never>(
  ctx: Context<A, E>,
  input: SubscribeInput,
  destinations: Option.Option<CheckoutDestinations>,
  nativeId?: string,
  authorizeCancel?: (planId: string) => Effect.Effect<void, F>,
  authorizeResume?: (planId: string) => Effect.Effect<void, F>,
) {
  const work = yield* prepare(ctx, input, Option.getOrUndefined(destinations), nativeId);
  // @lat: [[authorization#Host boundary]]
  if ("execute" in work) {
    if (work.kind === "change" && authorizeResume && work.replacesIntent)
      yield* authorizeResume(work.paidPlanId);
    if (work.kind === "end" && authorizeCancel) yield* authorizeCancel(work.paidPlanId);
    const result = yield* work.execute((id) => notifyCustomer(ctx, id));
    if (result.changed) yield* notifyCustomer(ctx, result.changed);
    if ("state" in result) {
      if (result.accepted) return accepted;
      if (result.state.status === "active") return yield* new SubscriptionUnknown();
      return yield* continuation(ctx.destinations, result.state);
    }
    if (result.outcome === "unknown") return yield* new SubscriptionUnknown();
    if (result.outcome === "accepted" && work.kind === "change") return accepted;
    if (result.outcome !== "scheduled")
      return yield* new SubscriptionConflict({ planId: input.planId });
    return { status: "scheduled", paymentUrl: null } as const;
  }
  if (work.kind === "accepted") {
    if (work.changed) yield* notifyCustomer(ctx, work.changed);
    return accepted;
  }
  const evidence = yield* work.payment;
  const result = yield* billingTransaction(ctx.db, (tx) => acceptStart(tx, ctx.tables, evidence));
  if (result.changed) yield* notifyCustomer(ctx, result.changed);
  if (result.accepted) return accepted;
  // @lat: [[billingApi#Shared errors]]
  if (work.kind === "create" && evidence.state.status === "closed")
    return yield* new SubscriptionConflict({ planId: input.planId });
  return yield* continuation(ctx.destinations, evidence.state);
});

// @lat: [[subscription#New subscriptions#Plan selection]]
const prepare = Effect.fnUntraced(function* <A, E>(
  ctx: Context<A, E>,
  input: SubscribeInput,
  destinations: CheckoutDestinations | undefined,
  nativeId?: string,
) {
  const { customerId, planId } = input;
  const { db, tables, catalog } = ctx;
  const entry = catalog.entries.find(({ plan }) => plan.id === planId);
  const owner = tables.synza_customer.where({ customerId }).include({
    subscriptions: tables.synza_subscription
      .where({ phase: { in: ["accepted", "scheduled", "pending"] }, endedAt: null })
      .include({
        planVersion: tables.synza_plan_version.select(
          "id",
          "planId",
          "groupId",
          "prices",
          "priceCurrency",
        ),
      }),
  });
  let sourceId: string | null | undefined;
  const initial = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const intent = yield* decide(tx);
      if (intent.kind !== "new") return intent;
      const { customer, source } = intent;
      const offer = yield* resolveOffer(tx, ctx, input);
      if (offer.kind === "free") {
        yield* activateFree(tx, tables, customer.id, offer, yield* DateTime.nowAsDate, source);
        return { kind: "accepted", changed: customer.id } as const;
      }
      const start = ctx.provider.subscription.start;
      if (!start || (input.forceCheckout && !destinations))
        return yield* new InvalidOfferSelection({ planId });
      const route = yield* start.route(tx, customer, input.forceCheckout ?? false);
      if ("resolve" in route)
        return { kind: "route", offer, resolve: route.resolve, start } as const;
      return yield* reserve(tx, customer.id, offer, route, start);
    }),
  );
  if (initial.kind !== "route") return initial;
  const route = yield* initial.resolve;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const intent = yield* decide(tx);
      if (intent.kind !== "new") return intent;
      return yield* reserve(tx, intent.customer.id, initial.offer, route, initial.start);
    }),
  );

  // Recheck ownership and occupancy after remote preference lookup and on Jazz conflicts.
  function* decide(tx: JazzTransaction) {
    const customer = Option.getOrUndefined(yield* tx.one(owner));
    nativeId ??= customer?.id;
    if (customer?.id !== nativeId) return yield* new SubscriptionConflict({ planId });
    if (!customer) return yield* new MissingCustomer({ customerId });

    const rows = customer.subscriptions;
    const matching = rows.filter((row) => row.planVersion?.planId === planId);
    const same = matching.find((row) => row.phase === "accepted") ?? matching[0];
    const group = same ? same.planVersion?.groupId : entry?.plan.group;
    const occupied = rows.filter(
      (row) =>
        !row.planVersion ||
        row.planVersion.planId === planId ||
        (group != null && row.planVersion.groupId === group),
    );
    // @lat: [[subscription#Cancel and move to Free]]
    const paid = occupied.find((row) => row.phase === "accepted" && row.billingInterval);
    if (same?.timing === "immediate" && same.phase === "pending" && !paid)
      return yield* new SubscriptionUnknown();
    if (paid?.planVersion && (same?.billingInterval || (!same && entry?.plan.prices))) {
      if (
        (sourceId !== undefined && sourceId !== paid.id) ||
        occupied.some(
          (row) => row !== paid && (row.sourceAssignmentId !== paid.id || !row.planVersion),
        )
      )
        return yield* new SubscriptionConflict({ planId });
      sourceId = paid.id;
      return yield* preparePaidChange(
        tx,
        ctx,
        input,
        paid,
        occupied.filter((row) => row !== paid),
      );
    }
    if (
      paid?.planVersion &&
      (same?.phase === "scheduled" || same?.phase === "pending" || (entry && !entry.plan.prices)) &&
      (!same || (same.planVersion && isFreeVersion(same.planVersion)))
    ) {
      if (input.interval !== undefined || input.intervalCount !== undefined || input.forceCheckout)
        return yield* new InvalidOfferSelection({ planId });
      if (
        (sourceId !== undefined && sourceId !== paid.id) ||
        occupied.some(
          (row) =>
            row !== paid &&
            (row.sourceAssignmentId !== paid.id ||
              (row.billingInterval && row.phase !== "scheduled")),
        )
      )
        return yield* new SubscriptionConflict({ planId });
      sourceId = paid.id;
      const end = ctx.provider.subscription.end;
      if (!end) return yield* new SubscriptionConflict({ planId });
      const freeVersionId =
        same?.planVersionId ??
        (entry
          ? Option.getOrUndefined(yield* findMatchingVersion(tx, tables, entry))?.id
          : undefined);
      if (!freeVersionId) return yield* new OfferUnavailable({ planId });
      const work = yield* end(tx, {
        action: "cancel",
        customerId: customer.id,
        assignmentId: paid.id,
        scheduledChangeId: occupied.find((row) => row.phase === "scheduled" && row.billingInterval)
          ?.id,
        freeVersionId,
      });
      return { kind: "end", paidPlanId: paid.planVersion.planId, ...work } as const;
    }
    if (same?.planVersion && !isFreeVersion(same.planVersion)) {
      if (!matchesSelection({ ...same, planVersion: same.planVersion }, input))
        return yield* new SubscriptionConflict({ planId });
      if (
        same.phase !== "pending" ||
        occupied.some((row) => row !== same && row.id !== same.sourceAssignmentId) ||
        (sourceId !== undefined && sourceId !== same.sourceAssignmentId)
      )
        return yield* new SubscriptionConflict({ planId });
      const start = ctx.provider.subscription.start;
      if (!start) return yield* new InvalidOfferSelection({ planId });
      const terms = yield* originalTerms(tx, same, ctx.provider.catalog.mappings);
      return { kind: "payment", ...(yield* start.inspect(tx, terms)) } as const;
    }
    // @lat: [[subscription#New subscriptions#Billing cycle selection]]
    if (
      (same || (entry && !entry.plan.prices)) &&
      (input.interval !== undefined || input.intervalCount !== undefined || input.forceCheckout)
    )
      return yield* new InvalidOfferSelection({ planId });
    const source = occupied[0];
    if (
      source &&
      (occupied.length > 1 ||
        source.phase !== "accepted" ||
        !source.planVersion ||
        !isFreeVersion(source.planVersion) ||
        source.accessEndsAt ||
        rows.some((row) => row.sourceAssignmentId === source.id))
    )
      return yield* new SubscriptionConflict({ planId });
    // @lat: [[subscription#Select the current Plan]]
    if (same) return { kind: "accepted", changed: undefined } as const;

    // @lat: [[authorization#Host boundary]]
    // A competing Start must not turn this request into a replacement on retry.
    if (sourceId === undefined) sourceId = source?.id ?? null;
    if (sourceId !== (source?.id ?? null)) return yield* new SubscriptionConflict({ planId });
    return { kind: "new", customer, source } as const;
  }
  function* reserve(
    tx: JazzTransaction,
    id: string,
    offer: Recurring,
    route: StartRoute,
    start: StartProvider<A, E>,
  ) {
    if (route.route === "checkout" && !destinations) return yield* new PaymentRequired({});
    const { interval, intervalCount, priceId, version } = offer;
    const row = yield* tx.insert(tables.synza_subscription, {
      customerId: id,
      planVersionId: version.id,
      phase: "pending",
      sourceAssignmentId: sourceId ?? null,
      billingInterval: interval,
      billingIntervalCount: intervalCount,
    });
    const { payment } = yield* start.reserve(
      tx,
      {
        customerId: row.customerId,
        selectionId: row.id,
        sourceAssignmentId: row.sourceAssignmentId,
        planVersionId: version.id,
        interval,
        intervalCount,
        priceId,
        currency: catalog.currency,
      },
      route,
      destinations,
    );
    return { kind: "create", payment } as const;
  }
});

const accepted = { status: "accepted", paymentUrl: null } as const;

// @lat: [[subscription#Change a Plan#Paid change admission]]
const preparePaidChange = Effect.fnUntraced(function* <A, E>(
  tx: JazzTransaction,
  ctx: Context<A, E>,
  input: SubscribeInput,
  paid: PaidSelection,
  selections: readonly PaidSelection[],
) {
  const { upgrade, change, hasConflictingExecution } = ctx.provider.subscription;
  const conflict = new SubscriptionConflict({ planId: input.planId });
  if (!paid.planVersion) return yield* conflict;
  const assigned = { ...paid, planVersion: paid.planVersion };
  const samePlan = paid.planVersion.planId === input.planId;
  if (samePlan && matchesSelection(assigned, input)) {
    if (selections.length || paid.accessEndsAt) return yield* conflict;
    // @lat: [[subscription#Pending payments and unknown outcomes]]
    if (hasConflictingExecution && (yield* hasConflictingExecution(tx, paid.id)))
      return yield* new SubscriptionUnknown();
    return { kind: "accepted", changed: undefined } as const;
  }
  const pending = selections.find((row) => row.phase === "pending");
  const scheduled = selections.find((row) => row.phase === "scheduled");
  if (selections.length !== Number(!!pending) + Number(!!scheduled)) return yield* conflict;
  const mappings = ctx.provider.catalog.mappings;
  const source = yield* originalTerms(tx, paid, mappings);
  // @lat: [[subscription#Change the billing cycle]]
  const captured = pending ?? scheduled;
  const repeat =
    captured?.billingInterval &&
    captured.planVersion?.planId === input.planId &&
    matchesSelection({ ...captured, planVersion: captured.planVersion }, input)
      ? captured
      : undefined;
  if (pending && !repeat) return yield* conflict;
  let target: ChangeRequest["target"];
  if (repeat) {
    target = yield* originalTerms(tx, repeat, mappings);
    if (pending?.timing === "immediate") {
      if (!upgrade || scheduled || pending.sourceAssignmentId !== paid.id) return yield* conflict;
      return {
        kind: "upgrade",
        ...(yield* upgrade(tx, { source, target, selectionId: pending.id })),
      } as const;
    }
  } else {
    if (input.forceCheckout) return yield* conflict;
    const offer = samePlan
      ? yield* resolveCycle(tx, ctx, assigned, input)
      : yield* resolveOffer(tx, ctx, input);
    if (
      offer.kind !== "recurring" ||
      offer.version.groupId !== paid.planVersion.groupId ||
      (!samePlan && !paid.planVersion.groupId) ||
      source.currency !== offer.version.priceCurrency
    )
      return yield* conflict;
    target = {
      planVersionId: offer.version.id,
      priceId: offer.priceId,
      currency: source.currency,
      interval: offer.interval,
      intervalCount: offer.intervalCount,
    };
    const comparison = comparePrices(assigned, offer);
    if (!comparison) return yield* conflict;
    if (comparison.sameCycle && comparison.higherAmount) {
      if (!upgrade || scheduled || paid.accessEndsAt) return yield* conflict;
      return { kind: "upgrade", ...(yield* upgrade(tx, { source, target })) } as const;
    }
  }
  if (!change) return yield* conflict;
  const request: ChangeRequest = {
    source,
    target,
    cutoff: paid.accessEndsAt,
    previousId: scheduled?.id,
    previous:
      !repeat && scheduled?.billingInterval
        ? yield* originalTerms(tx, scheduled, mappings)
        : undefined,
    selectionId: repeat?.id,
    boundary: repeat?.boundaryAt,
  };
  return {
    kind: "change",
    paidPlanId: paid.planVersion.planId,
    replacesIntent: !!paid.accessEndsAt || (!!scheduled && scheduled !== repeat),
    ...(yield* change(tx, request)),
  } as const;
});

// @lat: [[subscription#Subscription results]]
const continuation = Effect.fnUntraced(function* <A>(
  policy: BillingContext["destinations"],
  state: StartState<A>,
) {
  switch (state.status) {
    case "pending":
      return {
        status: "pending",
        paymentUrl: null,
        ...(state.reason && { reason: state.reason }),
      } as const;
    case "checkout":
      yield* approveCheckout(policy, state.destinations);
      return { status: "interaction_required", paymentUrl: state.url } as const;
    case "invoice":
      return {
        status: "interaction_required",
        paymentUrl: state.url,
        ...(state.invoice && { invoice: state.invoice }),
      } as const;
    case "authentication":
      return {
        status: "interaction_required",
        paymentUrl: null,
        requiredAction: state.action,
      } as const;
    case "closed":
    case "payment_required":
      return yield* new PaymentRequired({});
    case "active":
      return yield* Effect.die("Unaccepted active Start");
  }
});

type Recurring = Extract<Effect.Success<ReturnType<typeof resolveOffer>>, { kind: "recurring" }>;
type Context<A, E> = Pick<BillingContext, "db" | "tables" | "catalog" | "destinations" | "on"> & {
  provider: {
    catalog: BillingContext["provider"]["catalog"];
    subscription: SubscriptionOperations<A, E> & { readonly observations: Observations };
  };
};
