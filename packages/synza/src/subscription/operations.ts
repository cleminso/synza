/* Coordinate Subscribe, Cancel and Resume and run only confirmed work. */
import { Data, Effect, Option } from "effect";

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
  PaymentInteraction,
  UpgradeOutcome,
  RenewalResult,
} from "./contracts.ts";
import { assignmentPosition, decide, bindPosition } from "./selection.ts";
import type { Admission } from "./selection.ts";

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
  destinations: Option.Option<CheckoutDestinations>,
  caller?: Caller<F>,
) {
  const identity: Admission = { nativeId: caller?.customer.id };
  const decision = yield* billingTransaction(ctx.db, (tx) => decide(ctx, tx, input, identity));
  const { planId } = input;
  const conflict = new SubscriptionConflict({ planId });
  switch (decision.kind) {
    case "unchanged":
      return accepted;
    case "free":
      yield* notifyCustomer(ctx, decision.customerId);
      return accepted;
    case "start": {
      const { start } = ctx.provider.subscription;
      if (!start || (!decision.pending && input.forceCheckout && Option.isNone(destinations)))
        return yield* new InvalidOfferSelection({ planId });
      const outcome = yield* start(
        decision.customer,
        decision.source,
        decision.price,
        decision.pending?.id,
        input.forceCheckout ?? false,
        Option.getOrUndefined(destinations),
      );
      return yield* completePayment(ctx, outcome);
    }
    case "upgrade": {
      const { upgrade } = ctx.provider.subscription;
      if (!upgrade) return yield* conflict;
      const outcome = yield* upgrade(
        decision.source,
        decision.sourcePrice,
        decision.target,
        decision.pending,
      );
      return yield* completePayment(ctx, outcome);
    }
    case "schedule": {
      const { scheduleChange } = ctx.provider.subscription;
      if (!scheduleChange) return yield* conflict;
      if (caller && decision.withdrawsIntent)
        yield* caller.authorizeResume(decision.source.planVersion.planId);
      const result = yield* scheduleChange(
        decision.source,
        decision.sourcePrice,
        decision.target,
        decision.previousId,
        decision.prior,
        decision.existing,
      );
      const outcome = yield* renewalOutcome(ctx, result);
      if (outcome === "accepted") return accepted;
      if (outcome !== "scheduled") return yield* conflict;
      return scheduled;
    }
    case "end": {
      const { renew } = ctx.provider.subscription;
      if (!renew) return yield* conflict;
      if (caller) yield* caller.authorizeCancel(decision.source.planVersion.planId);
      const result = yield* renew(decision);
      if ((yield* renewalOutcome(ctx, result)) !== "scheduled") return yield* conflict;
      return scheduled;
    }
  }
});
const scheduled = { status: "scheduled", paymentUrl: null } as const;

// @lat: [[webhook#Handler execution]]
const completePayment = Effect.fnUntraced(function* <A, E>(
  ctx: Context<A, E>,
  outcome: UpgradeOutcome<A, E>,
) {
  if (outcome.changed) yield* notifyCustomer(ctx, outcome.changed);
  const interaction =
    "readInteraction" in outcome
      ? yield* outcome.readInteraction
      : yield* Effect.fromResult(outcome.result);
  if (interaction === "accepted") return accepted;
  return yield* paymentResult(ctx.destinations, interaction);
});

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
  const identity: Admission = { nativeId };
  const { current, paidChange } = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const customer = Option.getOrUndefined(
        yield* readSubscriptionOwner(tx, ctx.tables, { customerId }),
      );
      if (!customer) return yield* new MissingCustomer({ customerId });
      const position = yield* Effect.fromResult(assignmentPosition(customer.subscriptions, planId));
      const { current, paidChange } = position;
      if (!current || current !== position.named) return yield* new MissingSubscription();
      if (!bindPosition(identity, customer.id, position) || isFreeVersion(current.planVersion))
        return yield* new SubscriptionConflict({ planId });
      return { current, paidChange };
    }),
  );
  const { renew } = ctx.provider.subscription;
  if (!renew) return yield* new SubscriptionConflict({ planId });
  const outcome = yield* renewalOutcome(
    ctx,
    yield* renew({
      action,
      source: current,
      scheduledChangeId: paidChange?.id,
    }),
  );
  if (outcome === "terminated") return yield* new MissingSubscription();
  if (outcome === "refused") return yield* new SubscriptionConflict({ planId });
  if (outcome !== expected.status) return yield* new SubscriptionUnknown();
  return { ...expected };
});

// @lat: [[subscription#Subscription results]]
const paymentResult = Effect.fnUntraced(function* <A>(
  policy: BillingContext["destinations"],
  state: PaymentInteraction<A>,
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
