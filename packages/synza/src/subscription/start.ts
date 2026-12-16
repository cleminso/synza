/* Select or continue one subscription before starting any provider work. */
import { Data, DateTime, Effect, Option, Redacted, Schema, Struct } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { subscriptionOptions } from "#api/commands.ts";
import { approveCheckout } from "#api/destinations.ts";
import { decodePlansEffect } from "#catalog/declarations.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import { mappingReadiness, selectVersion } from "#catalog/selection.ts";
import type { AcceptedMappings } from "#catalog/selection.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { activateFree } from "./activation.ts";
import type { HostedInvoice } from "./completion.ts";
import { currentStart, occupiedPlans, selectionCustomer, startSource } from "./occupancy.ts";
import type { Occupied } from "./occupancy.ts";
import {
  acceptanceError,
  MissingCheckoutDestinations,
  bindPayment,
  resumeStart,
  verifyPayment,
  paymentResult,
  selectionForBinding,
} from "./paidStart.ts";
import type { BoundRoute, SubscriptionProvider } from "./paidStart.ts";
import { existingTerms, selectCycle, validateFree } from "./selection.ts";

type StartContext<Action, E, ReadError, PrepareError> = Pick<
  BillingContext,
  "db" | "tables" | "plans" | "currency" | "destinations" | "notify"
> & {
  readonly provider: {
    readonly catalog: CatalogProvider;
    readonly subscription: SubscriptionProvider<Action, E, ReadError, PrepareError>;
  };
};

// @lat: [[subscription#Subscription command decisions]]
export const subscribe = Effect.fnUntraced(function* <Action, E, ReadError, PrepareError>(
  ctx: StartContext<Action, E, ReadError, PrepareError>,
  input: unknown,
) {
  const selection = yield* prepareStart(ctx, input);
  if (selection._tag === "Activated" || selection._tag === "Current") {
    if (selection._tag === "Activated" && ctx.notify) yield* ctx.notify(selection.customerId);
    return { status: "accepted", paymentUrl: null } as const;
  }
  const outcome = yield* verifyPayment(ctx, selection);
  return yield* paymentResult(selection.subscriptionId, outcome, ctx.destinations);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const prepareStart = Effect.fnUntraced(function* <Action, E, ReadError, PrepareError>(
  ctx: StartContext<Action, E, ReadError, PrepareError>,
  input: unknown,
) {
  const request = yield* decode(input).pipe(
    Effect.mapError((cause) => new InvalidSelection({ cause: Redacted.make(cause) })),
  );
  const destinations = yield* approveCheckout(ctx.destinations, request);
  const { forceCheckout = false } = request;
  const selection = yield* captureSelection(
    ctx,
    request,
    forceCheckout && Option.isNone(destinations),
  );
  if (selection._tag !== "Prepare") return selection;
  return yield* bindPayment(ctx, selection, forceCheckout, destinations);
});

type SelectionContext<ReadError> = Pick<BillingContext, "db" | "tables" | "plans" | "currency"> & {
  readonly provider: {
    readonly catalog: { readonly mappings: AcceptedMappings };
    readonly subscription: { readonly boundRoute: BoundRoute<ReadError> };
  };
};

// @lat: [[subscription#New subscriptions#Plan selection]]
const captureSelection = Effect.fnUntraced(function* <ReadError>(
  { db, tables, plans: declarations, currency, provider }: SelectionContext<ReadError>,
  request: SubscribeInput,
  missingDestinations: boolean,
) {
  const { customerId, planId } = request;
  let bound = Option.none<string>();
  let attemptedId = Option.none<string>();
  return yield* billingTransaction(db, select).pipe(
    Effect.mapError((error) =>
      acceptanceError(error, { stage: "selection", subscriptionId: attemptedId }),
    ),
  );

  function select(tx: JazzTransaction) {
    return Effect.gen(function* () {
      attemptedId = Option.none();
      const owner = yield* selectionCustomer(tx, tables, customerId, bound);
      bound = Option.some(owner.id);
      const occupied = yield* occupiedPlans(tx, tables, owner.id);
      const existing = occupied.find(({ version }) => version.planId === planId);
      if (!existing) return yield* selectNew(tx, owner, occupied);
      const { subscription, version } = existing;
      if (version.prices === null) {
        yield* validateFree(request);
        return yield* currentStart(occupied, existing);
      }
      const terms = yield* Effect.fromResult(existingTerms(existing, request));
      if (subscription.phase === "pending") attemptedId = Option.some(subscription.id);
      const resumed = yield* resumeStart(
        tx,
        provider.subscription.boundRoute,
        occupied,
        existing,
        terms.currency,
      );
      if (resumed._tag !== "Prepare") return resumed;
      if (missingDestinations) return yield* new MissingCheckoutDestinations();
      return selectionForBinding(owner, planId, subscription, terms);
    });
  }

  // @lat: [[catalog#Publish and update Plans#Purchase selection]]
  function selectNew(tx: JazzTransaction, owner: SynzaCustomer, occupied: Occupied) {
    return Effect.gen(function* () {
      const plans = yield* decodePlansEffect(declarations);
      const plan = plans.find((item) => item.id === planId);
      if (!plan) return yield* new UnavailablePlan({ planId });
      const { prices } = plan;
      if (!prices) yield* validateFree(request);
      else if (missingDestinations) return yield* new MissingCheckoutDestinations();
      const cycle = prices ? yield* Effect.fromResult(selectCycle(prices, request)) : null;
      const source = yield* Effect.fromResult(
        startSource(occupied, planId, plan.group ?? null, prices ? currency : null),
      );
      const { offer } = yield* selectVersion(tx, tables, plan, currency, (id) =>
        prices ? mappingReadiness(tx, id, prices, provider.catalog.mappings) : Effect.succeed(true),
      );
      if (Option.isNone(offer)) return yield* new UnavailablePlan({ planId });
      const { planVersionId } = offer.value;
      // @lat: [[subscription#New subscriptions#Activation]]
      if (!cycle) {
        const activation = Option.isSome(source)
          ? ({ _tag: "Replace", source: source.value } as const)
          : ({ _tag: "Start", customerId: owner.id } as const);
        const assignment = yield* activateFree(
          tx,
          tables,
          activation,
          planVersionId,
          yield* DateTime.nowAsDate,
        );
        attemptedId = Option.some(assignment.id);
        return { _tag: "Activated", customerId: owner.id } as const;
      }
      const subscription = yield* tx.insert(tables.synza_subscription, {
        customerId: owner.id,
        planVersionId,
        sourceAssignmentId: Option.getOrNull(Option.map(source, (row) => row.id)),
        phase: "pending",
        timing: "immediate",
        billingInterval: cycle.interval,
        billingIntervalCount: cycle.intervalCount,
      });
      attemptedId = Option.some(subscription.id);
      return selectionForBinding(owner, planId, subscription, { currency, ...cycle });
    });
  }
});

const Command = Schema.Struct({
  customerId: Schema.NonEmptyString,
  planId: Schema.NonEmptyString,
  ...Struct.map(subscriptionOptions, Schema.optional),
});
export interface SubscribeInput<PlanId extends string = string> extends Omit<
  typeof Command.Type,
  "planId"
> {
  readonly planId: PlanId;
}
// @lat: [[subscription#Subscription results]]
export type SubscribeResult<Action = { readonly type: string }> =
  | { readonly status: "accepted" | "pending"; readonly paymentUrl: null }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: string;
      readonly invoice: null;
      readonly requiredAction: null;
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly invoice: HostedInvoice;
      readonly requiredAction: null;
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly invoice: null;
      readonly requiredAction: Action;
    };
const decode = Schema.decodeUnknownEffect(Command, { onExcessProperty: "error" });

class InvalidSelection extends Data.TaggedError("InvalidSelection")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
class UnavailablePlan extends Data.TaggedError("UnavailablePlan")<{ planId: string }> {}
