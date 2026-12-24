/* Coordinate Subscribe, Cancel and Resume and run only confirmed work. */
import { Data, DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { commands } from "#api/commands.ts";
import type { BrowserCommand, Results } from "#api/commands.ts";
import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations } from "#api/destinations.ts";
import { PaymentRequired } from "#api/failure.ts";
import { defineEndpoint } from "#api/http.ts";
import { notifyCustomer } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import { InvalidOfferSelection, isFreeVersion } from "#catalog/offers.ts";
import { MissingCustomer, readSubscriptionOwner } from "#customer/read.ts";
import type { Observations } from "#customer/subscriptions.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";
import type { PaymentAction, SubscriptionOperations } from "#setup/provider.ts";

import { activateFree } from "./activation.ts";
import {
  readCommand,
  readEndCommand,
  readEndRequest,
  readRequest,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "./contracts.ts";
import type {
  EndInput,
  SubscribeInput,
  SubscriptionPaymentState,
  StartRoute,
  StartResult,
  RenewalResult,
} from "./contracts.ts";
import {
  assignmentPosition,
  checkExecution,
  readPosition,
  evaluateSelection,
  bindPosition,
} from "./selection.ts";
import type { Admission, PlanPosition, Selection } from "./selection.ts";
import { bindTerms, resolveTerms } from "./terms.ts";
import type { Assignment, RecurringTerms } from "./terms.ts";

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
    execute: (ctx, input, { caller, destinations }) => selectPlan(ctx, input, destinations, caller),
  }),
);

// @lat: [[subscription#Cancel and move to Free]]
export const cancel = endCommand(commands.cancel, { status: "scheduled" });

// @lat: [[subscription#Resume]]
export const resume = endCommand(commands.resume, { status: "accepted" });

const accepted = { status: "accepted", paymentUrl: null } as const;

// @lat: [[authorization#Host boundary]]
const selectPlan = Effect.fnUntraced(function* <A, E, F = never>(
  ctx: Context<A, E>,
  input: SubscribeInput,
  approved: Option.Option<CheckoutDestinations>,
  caller?: Caller<F>,
) {
  const destinations = Option.getOrUndefined(approved);
  const identity: Admission = { nativeId: caller?.customer.id };
  const execute = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const position = yield* readPosition(ctx, tx, input, identity);
      const decision = yield* evaluateSelection(ctx, tx, position, input);
      switch (decision.kind) {
        case "unchanged":
          return Effect.succeed(accepted);
        case "free":
          yield* activateFree(
            ctx,
            tx,
            position.customer.id,
            decision,
            yield* DateTime.nowAsDate,
            position.current,
          );
          return Effect.as(notifyCustomer(ctx, position.customer.id), accepted);
        case "continue":
          return yield* inspectStart(ctx, tx, decision.selection);
        case "start":
          return yield* startPayment(ctx, tx, position, input, decision.terms, destinations);
        case "change":
          return yield* changePlan(ctx, tx, decision, caller);
        case "end":
          return yield* endPlan(ctx, tx, decision, caller);
      }
    }),
  );
  return yield* execute;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const inspectStart = Effect.fnUntraced(function* <A, E>(
  ctx: Context<A, E>,
  tx: JazzTransaction,
  selection: Assignment,
) {
  const inspect = ctx.provider.subscription.inspectStart;
  if (!inspect) return yield* new InvalidOfferSelection({ planId: selection.planVersion.planId });
  const terms = yield* resolveTerms(ctx, tx, selection, ctx.provider.catalog.mappings);
  return finishStart(ctx, yield* inspect(tx, terms));
});

// @lat: [[stripe#Payment route selection]]
const startPayment = Effect.fnUntraced(function* <A, E>(
  ctx: Context<A, E>,
  tx: JazzTransaction,
  position: PlanPosition,
  input: SubscribeInput,
  terms: RecurringTerms,
  destinations: CheckoutDestinations | undefined,
) {
  const { route, reserveStart } = ctx.provider.subscription;
  const { planId, forceCheckout } = input;
  if (!route || !reserveStart || (forceCheckout && !destinations))
    return yield* new InvalidOfferSelection({ planId });
  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const reserve = function* (
    writes: JazzTransaction,
    { customer, current }: PlanPosition,
    paymentRoute: StartRoute,
  ) {
    if (paymentRoute.route === "checkout" && !destinations) return yield* new PaymentRequired({});
    const row = yield* writes.insert(ctx.tables.synza_subscription, {
      customerId: customer.id,
      planVersionId: terms.planVersionId,
      phase: "pending",
      sourceAssignmentId: current?.id ?? null,
      billingInterval: terms.interval,
      billingIntervalCount: terms.intervalCount,
    });
    const execute = yield* reserveStart(
      writes,
      bindTerms(row, terms),
      paymentRoute,
      destinations,
      customer.subscriptions,
    );
    return finishStart(ctx, execute, planId);
  };
  const selected = yield* route(tx, position.customer, forceCheckout ?? false);
  if ("route" in selected) return yield* reserve(tx, position, selected);
  // A competing Start can win during preference lookup. Only inspect its payment.
  return Effect.gen(function* () {
    const resolved = yield* selected.resolve;
    const execute = yield* billingTransaction(ctx.db, (writes) =>
      Effect.gen(function* () {
        const fresh = yield* readPosition(ctx, writes, input, position.identity);
        if (fresh.pending) return yield* inspectStart(ctx, writes, fresh.pending);
        if (fresh.current?.billingInterval) {
          yield* checkExecution(ctx.provider.subscription, writes, fresh.current.id);
          return Effect.succeed(accepted);
        }
        return yield* reserve(writes, fresh, resolved);
      }),
    );
    return yield* execute;
  });
});

// @lat: [[subscription#New subscriptions#Activation]]
const finishStart = Effect.fnUntraced(function* <A, E>(
  ctx: Context<A, E>,
  execute: Effect.Effect<StartResult<A>, E>,
  createdPlanId?: string,
) {
  const { state, changed } = yield* execute;
  if (changed) yield* notifyCustomer(ctx, changed);
  if (createdPlanId && state.status === "closed")
    return yield* new SubscriptionConflict({ planId: createdPlanId });
  return yield* paymentResult(ctx.destinations, state);
});

// @lat: [[authorization#Host boundary]]
const changePlan = Effect.fnUntraced(function* <A, E, F>(
  ctx: Context<A, E>,
  tx: JazzTransaction,
  change: Extract<Selection, { kind: "change" }>,
  caller?: Caller<F>,
) {
  const { upgrade, scheduleChange } = ctx.provider.subscription;
  const { current, planId } = change;
  const conflict = new SubscriptionConflict({ planId });
  if (change.timing === "immediate") {
    if (!upgrade) return yield* conflict;
    const execute = yield* upgrade(tx, change.request, current);
    return Effect.gen(function* () {
      const { changed, payment } = yield* execute;
      if (changed) yield* notifyCustomer(ctx, changed);
      return yield* paymentResult(ctx.destinations, yield* payment);
    });
  }
  if (!scheduleChange) return yield* conflict;
  const execute = yield* scheduleChange(tx, change.request, current);
  return Effect.gen(function* () {
    if (caller && change.withdraw) yield* caller.authorizeResume(current.planVersion.planId);
    const outcome = yield* renewalOutcome(ctx, yield* execute);
    if (outcome === "accepted") return accepted;
    if (outcome !== "scheduled") return yield* conflict;
    return scheduled;
  });
});

const scheduled = { status: "scheduled", paymentUrl: null } as const;
// @lat: [[subscription#Cancel and move to Free]]
const endPlan = Effect.fnUntraced(function* <A, E, F>(
  ctx: Context<A, E>,
  tx: JazzTransaction,
  { source, planId, freeVersionId, scheduledChangeId }: Extract<Selection, { kind: "end" }>,
  caller?: Caller<F>,
) {
  const { end } = ctx.provider.subscription;
  const conflict = new SubscriptionConflict({ planId });
  if (!end) return yield* conflict;
  const execute = yield* end(
    tx,
    {
      action: "cancel",
      customerId: source.customerId,
      assignmentId: source.id,
      freeVersionId,
      scheduledChangeId,
    },
    source,
  );
  return Effect.gen(function* () {
    if (caller) yield* caller.authorizeCancel(source.planVersion.planId);
    if ((yield* renewalOutcome(ctx, yield* execute)) !== "scheduled") return yield* conflict;
    return scheduled;
  });
});

// @lat: [[webhook#Handler execution]]
const renewalOutcome = Effect.fnUntraced(function* <A, E>(
  ctx: Context<A, E>,
  result: RenewalResult<E>,
) {
  if (result.changed) yield* notifyCustomer(ctx, result.changed);
  if (result.failure !== undefined) return yield* Effect.fail(result.failure);
  if (result.outcome === "unknown") return yield* new SubscriptionUnknown();
  return result.outcome;
});

// @lat: [[subscription#Subscription command decisions]]
const changeRenewal = Effect.fnUntraced(function* <A extends "cancel" | "resume">(
  ctx: BillingContext,
  { customerId, planId }: EndInput,
  action: A,
  expected: Results<PaymentAction>[A],
  nativeId?: string,
) {
  const { tables } = ctx;
  const identity: Admission = { nativeId };
  const execute = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const customer = Option.getOrUndefined(
        yield* readSubscriptionOwner(tx, tables, { customerId }),
      );
      if (!customer) return yield* new MissingCustomer({ customerId });
      const position = yield* Effect.fromResult(assignmentPosition(customer.subscriptions, planId));
      const { current, scheduled } = position;
      if (!current || current !== position.named) return yield* new MissingSubscription();
      const end = ctx.provider.subscription.end;
      if (
        !bindPosition(identity, customer.id, position) ||
        isFreeVersion(current.planVersion) ||
        !end
      )
        return yield* new SubscriptionConflict({ planId });
      return yield* end(
        tx,
        {
          action,
          customerId: customer.id,
          assignmentId: current.id,
          scheduledChangeId: scheduled?.billingInterval ? scheduled.id : undefined,
        },
        current,
      );
    }),
  );
  const outcome = yield* renewalOutcome(ctx, yield* execute);
  if (outcome === "terminated") return yield* new MissingSubscription();
  if (outcome === "refused") return yield* new SubscriptionConflict({ planId });
  if (outcome !== expected.status) return yield* new SubscriptionUnknown();
  return { ...expected };
});
// @lat: [[subscription#Subscription results]]
const paymentResult = Effect.fnUntraced(function* <A>(
  policy: BillingContext["destinations"],
  state: SubscriptionPaymentState<A>,
) {
  switch (state.status) {
    case "active":
      return accepted;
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
  }
});

class MissingSubscription extends Data.TaggedError("MissingSubscription")<{}> {}

// @lat: [[subscription#Subscription command decisions]]
function endCommand<A extends "cancel" | "resume">(
  command: BrowserCommand<A>,
  expected: Results<PaymentAction>[NoInfer<A>],
) {
  return Object.assign(
    defineOperation(readEndCommand)((ctx: BillingContext, input) =>
      changeRenewal(ctx, input, command.action, expected),
    ),
    defineEndpoint({
      command,
      input: readEndRequest,
      execute: (ctx, input, { caller }) =>
        changeRenewal(ctx, input, command.action, expected, caller.customer.id),
    }),
  );
}

type Caller<F> = {
  readonly customer: { readonly id: string };
  readonly authorizeCancel: (planId: string) => Effect.Effect<void, F>;
  readonly authorizeResume: (planId: string) => Effect.Effect<void, F>;
};
type Context<A, E> = Pick<BillingContext, "db" | "tables" | "catalog" | "destinations" | "on"> & {
  provider: {
    catalog: BillingContext["provider"]["catalog"];
    subscription: SubscriptionOperations<A, E> & { readonly observations: Observations };
  };
};
