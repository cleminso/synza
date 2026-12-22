/* Select a Plan and execute its commercial operation after local acceptance. */
import { DateTime, Effect, Equal, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { commands } from "#api/commands.ts";
import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations } from "#api/destinations.ts";
import { SynzaError } from "#api/error.ts";
import { defineEndpoint } from "#api/http.ts";
import { notifyCustomer } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import {
  isFreeVersion,
  matchesBillingCycle,
  subscriptionVersion,
  selectFreeOffer,
  selectSubscriptionOffer,
} from "#catalog/offers.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SynzaOptions } from "#setup/options.ts";

import { activateFree } from "./activation.ts";
import { readCommand, readRequest } from "./api.ts";
import type { SubscribeInput } from "./api.ts";
import { readSubscriber } from "./read.ts";
import type { Commitment } from "./read.ts";
import { changePlan, moveToFree, paidChange } from "./renewal.ts";
import type { Subscriber } from "./renewal.ts";
import {
  matchesPurchase,
  replacementSource,
  selectChange,
  selectPlan,
  selectRenewal,
} from "./selection.ts";
import { completePurchase, existingSelection, selectStart, startSource } from "./start.ts";

type Command = {
  input: SubscribeInput;
  destinations: Option.Option<CheckoutDestinations>;
  caller: Subscriber;
};

export const subscribe = Object.assign(
  defineOperation(readCommand)(
    Effect.fn("subscribe")(function* <O extends SynzaOptions>(
      ctx: BillingContext<O>,
      input: SubscribeInput,
    ) {
      const destinations = yield* approveCheckout(ctx.destinations, input);
      return yield* executeSubscribe(ctx, { input, destinations, caller: { kind: "trusted" } });
    }),
  ),
  defineEndpoint({
    command: commands.subscribe,
    input: readRequest,
    execute: (ctx, input, resolved) => executeSubscribe(ctx, { input, ...resolved }),
  }),
);

// @lat: [[subscription#Subscription results]]
const executeSubscribe = Effect.fnUntraced(function* <O extends SynzaOptions>(
  ctx: BillingContext<O>,
  command: Command,
) {
  const { outcome, changed } = yield* selectSubscription(ctx, command);
  if (changed) yield* notifyCustomer(ctx, changed);
  if (outcome.status === "unknown") return yield* Effect.fail(new SynzaError("OUTCOME_UNKNOWN"));
  if (outcome.status === "closed") return yield* Effect.fail(new SynzaError("CONFLICT"));
  if (outcome.status === "payment_required")
    return yield* Effect.fail(new SynzaError("PAYMENT_REQUIRED"));
  if (outcome.status !== "open") return outcome;
  if (!outcome.paymentUrl || !outcome.destinations)
    return yield* Effect.fail(new SynzaError("PAYMENT_REQUIRED"));
  yield* approveCheckout(ctx.destinations, outcome.destinations);
  return { status: "interaction_required", paymentUrl: outcome.paymentUrl } as const;
});

// @lat: [[subscription#Subscription command decisions]]
const selectSubscription = Effect.fnUntraced(function* <O extends SynzaOptions>(
  ctx: BillingContext<O>,
  { input, caller, destinations }: Command,
) {
  const { tables } = ctx;
  let nativeId = caller.kind === "http" ? caller.customer.id : undefined;
  let original: Selection | undefined;
  const selected = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const { owner, selections } = yield* readSubscriber(tx, tables, input.customerId);
      if (nativeId !== undefined && nativeId !== owner?.id)
        return yield* Effect.fail(new SynzaError("CONFLICT"));
      if (!owner) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
      nativeId = owner.id;

      const choice = yield* chooseSubscription(tx, ctx, input, selections);
      if (original && !sameSelection(original, choice))
        return yield* Effect.fail(new SynzaError("CONFLICT"));
      original = choice;

      switch (choice.kind) {
        case "free":
          yield* activateFree(
            tx,
            tables,
            owner.id,
            yield* DateTime.nowAsDate,
            choice.offer,
            choice.source,
          );
          return { kind: "accepted", changed: owner.id } as const;
        case "existing":
          return yield* existingSelection(tx, ctx, choice.same);
        case "end":
        case "change":
          return choice;
        case "start":
          return yield* selectStart(
            tx,
            ctx,
            { customer: owner, ...choice },
            {
              destinations,
              forceCheckout: !!input.forceCheckout,
            },
          );
      }
    }),
  );

  if (selected.kind === "end") return yield* moveToFree(ctx, caller, selected);
  if (selected.kind === "change") return yield* changePlan(ctx, caller, selected);
  return yield* completePurchase(ctx, selected);
});

// @lat: [[subscription#New subscriptions#Plan selection]]
const chooseSubscription = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: BillingContext,
  input: SubscribeInput,
  selections: readonly Commitment[],
) {
  const decision = yield* Effect.fromResult(selectPlan(input, selections, ctx.catalog));
  if (decision.kind === "existing") return decision;
  if (decision.kind === "free") {
    const selected = yield* selectFreeOffer(tx, ctx.tables, decision.entry);
    if (Option.isNone(selected)) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
    const offer = selected.value;
    const source = yield* Effect.fromResult(
      replacementSource(selections, offer.planVersion.groupId),
    );
    return { kind: "free", offer, source } as const;
  }
  if (decision.kind === "end") {
    const source = decision.paid;
    const version = yield* subscriptionVersion(tx, ctx.tables, decision.target);
    const { id, planId, groupId } = version;
    if (!groupId || groupId !== source.planVersion.groupId || !isFreeVersion(version))
      return yield* Effect.fail(new SynzaError("CONFLICT"));
    const agreement = yield* Effect.fromResult(selectRenewal(selections, source, { id, planId }));
    return { kind: "end", agreement, planId: source.planVersion.planId } as const;
  }

  // @lat: [[subscription#Change the billing cycle]]
  const target = yield* selectSubscriptionOffer(tx, ctx, decision.choice);
  const change = yield* Effect.fromResult(
    selectChange(input.forceCheckout, selections, target, decision.assigned),
  );
  if (!change) {
    const sourceId = yield* startSource(ctx, selections, target);
    return { kind: "start", target, sourceId } as const;
  }
  const { source, terms } = change;
  const agreement = yield* Effect.fromResult(selectRenewal(selections, source, terms));
  return paidChange(agreement, source.planVersion.planId, terms);
});

type Selection = Effect.Success<ReturnType<typeof chooseSubscription>>;

// @lat: [[authorization#Host boundary]]
// A transaction retry can join an identical winning purchase, never select a new source.
function sameSelection(first: Selection, next: Selection) {
  switch (first.kind) {
    case "existing":
      return next.kind === "existing" && first.same.id === next.same.id;
    case "free":
      if (next.kind === "existing") return next.same.planVersionId === first.offer.planVersion.id;
      return (
        next.kind === "free" &&
        first.source?.id === next.source?.id &&
        first.offer.planVersion.id === next.offer.planVersion.id
      );
    case "start": {
      if (next.kind === "existing")
        return !next.same.timing && matchesPurchase(next.same, first.target, first.sourceId);
      return (
        next.kind === "start" &&
        first.sourceId === next.sourceId &&
        first.target.version.id === next.target.version.id &&
        first.target.priceId === next.target.priceId
      );
    }
    case "end":
      return next.kind === "end" && Equal.equals(first.agreement, next.agreement);
    case "change":
      if (next.kind === "existing") {
        const { terms, agreement } = first;
        const { same } = next;
        if (same.planVersionId !== terms.planVersionId || !matchesBillingCycle(same, terms))
          return false;
        // @lat: [[subscription#Change the billing cycle]]
        // An applied cycle keeps the assignment and closes the selection.
        if (same.id === agreement.assignmentId)
          return same.phase === "accepted" && terms.timing === "periodEnd";
        return same.sourceAssignmentId === agreement.assignmentId && same.timing === terms.timing;
      }
      return (
        next.kind === "change" &&
        Equal.equals(first.agreement, next.agreement) &&
        Equal.equals(first.terms, next.terms)
      );
  }
}
