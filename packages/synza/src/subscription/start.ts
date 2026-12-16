/* Select or continue one subscription before starting any provider work. */
import { Data, DateTime, Effect, Option, Redacted, Result, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { approveCheckout } from "#api/destinations.ts";
import type { Destinations } from "#api/destinations.ts";
import { decodePlansEffect, isPriceList } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { mappingReadiness, selectVersion } from "#catalog/selection.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { activateFree } from "./activation.ts";
import {
  currentStart,
  occupiedPlans,
  selectionCustomer,
  StartConflict,
  startSource,
} from "./occupancy.ts";
import type { Occupied } from "./occupancy.ts";
import {
  acceptanceError,
  MissingCheckoutDestinations,
  paidStarts,
  paymentResult,
  selectionForBinding,
} from "./paidStart.ts";
import type { StartProvider, StartRead, Tables } from "./paidStart.ts";

export function subscriptions<Action, BindingError, RouteError, ReadError, RecheckError>(
  db: JazzDb,
  tables: Tables,
  declarations: readonly Plan[],
  currency: Currency,
  provider: StartProvider<StartRead<Action, ReadError, RecheckError>, BindingError, RouteError>,
  policy: Destinations,
) {
  const { resumeStart, bindPayment, verifyPayment } = paidStarts(db, tables, provider);

  // @lat: [[subscription#Subscription command decisions]]
  const subscribe = Effect.fnUntraced(function* (input: unknown) {
    const selection = yield* prepareStart(input);
    if (selection._tag === "Current") return { status: "accepted", paymentUrl: null } as const;
    const outcome = yield* verifyPayment(selection);
    return yield* paymentResult(selection.subscriptionId, outcome, policy);
  });

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const prepareStart = Effect.fnUntraced(function* (input: unknown) {
    const request = yield* decode(input).pipe(
      Effect.mapError((cause) => new InvalidSelection({ cause: Redacted.make(cause) })),
    );
    const destinations = yield* approveCheckout(policy, request);
    const { forceCheckout = false } = request;
    const selection = yield* captureSelection(
      request,
      forceCheckout && Option.isNone(destinations),
    );
    if (selection._tag !== "Prepare") return selection;
    return yield* bindPayment(selection, forceCheckout, destinations);
  });

  // @lat: [[subscription#New subscriptions#Plan selection]]
  const captureSelection = Effect.fnUntraced(function* (
    request: Command,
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
        const resumed = yield* resumeStart(tx, occupied, existing, terms.currency);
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
          prices ? mappingReadiness(tx, id, prices, provider.mappings) : Effect.succeed(true),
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
          return { _tag: "Current", subscriptionId: assignment.id } as const;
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

  return { subscribe, prepareStart };
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
function validateFree(request: Command) {
  return request.interval !== undefined ||
    request.intervalCount !== undefined ||
    request.forceCheckout
    ? Effect.fail(new InvalidFreeSelection({ planId: request.planId }))
    : Effect.void;
}

function existingTerms({ subscription, version }: Occupied[number], request: Command) {
  return Result.gen(function* () {
    const { planId } = request;
    if (
      subscription.timing !== "immediate" ||
      !version.priceCurrency ||
      !isPriceList(version.prices)
    )
      return yield* Result.fail(new StartConflict({ planId }));
    const cycle = yield* selectCycle(version.prices, request);
    if (
      subscription.billingInterval !== cycle.interval ||
      subscription.billingIntervalCount !== cycle.intervalCount
    )
      return yield* Result.fail(new StartConflict({ planId }));
    return { currency: version.priceCurrency, ...cycle };
  });
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
function selectCycle(prices: NonNullable<Plan["prices"]>, request: Command) {
  const interval = request.interval ?? (prices.length === 1 ? prices[0].interval : undefined);
  const intervalCount = request.intervalCount ?? 1;
  if (
    !interval ||
    interval === "once" ||
    !prices.some((price) => price.interval === interval && price.intervalCount === intervalCount)
  )
    return Result.fail(new InvalidBillingCycle({ planId: request.planId }));
  return Result.succeed({ interval, intervalCount });
}

const Command = Schema.Struct({
  customerId: Schema.NonEmptyString,
  planId: Schema.NonEmptyString,
  interval: Schema.optional(Schema.Literals(["month", "year"])),
  intervalCount: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  timing: Schema.optional(Schema.Literals(["immediate", "periodEnd"])),
  forceCheckout: Schema.optional(Schema.Boolean),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
});
type Command = typeof Command.Type;
const decode = Schema.decodeUnknownEffect(Command, { onExcessProperty: "error" });

class InvalidSelection extends Data.TaggedError("InvalidSelection")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
class InvalidFreeSelection extends Data.TaggedError("InvalidFreeSelection")<{ planId: string }> {}
class UnavailablePlan extends Data.TaggedError("UnavailablePlan")<{ planId: string }> {}
class InvalidBillingCycle extends Data.TaggedError("InvalidBillingCycle")<{ planId: string }> {}
