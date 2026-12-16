/* Prepare one paid Start and accept its verified payment. */
import { Array, Data, Effect, Match, Option, Redacted, Result, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { decodePlansEffect, isPriceList } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { mappingReadiness, selectVersion } from "#catalog/selection.ts";
import type { AcceptedMappings } from "#catalog/selection.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { completePaidStart, StaleObservation } from "./completion.ts";
import type { DirectEvidence, DirectOutcome } from "./completion.ts";
import {
  isCurrentStart,
  matchesSelection,
  occupiedPlans,
  PaidStartConflict,
  selectionCustomer,
  startSource,
  verifySource,
} from "./occupancy.ts";
import type { Occupied, StartTerms } from "./occupancy.ts";

export function paidStarts<
  Action,
  Checkout extends { readonly route: "checkout" },
  BindingError,
  RouteError,
  DirectError,
  RecheckError,
>(
  db: JazzDb,
  tables: Tables,
  declarations: readonly Plan[],
  currency: Currency,
  provider: StartProvider<
    Checkout,
    DirectRead<Action, DirectError, RecheckError>,
    BindingError,
    RouteError
  >,
  policy: Destinations,
) {
  type Read = DirectRead<Action, DirectError, RecheckError>;

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const startPaidPlan = Effect.fnUntraced(function* (input: unknown) {
    const selection = yield* preparePaidStart(input);
    if (selection._tag === "Current") return { status: "accepted", paymentUrl: null } as const;
    if (selection.route === "checkout") return { status: "checkout_prepared", selection } as const;
    const outcome = yield* verifyPayment(selection);
    return yield* paymentResult(selection.subscriptionId, outcome);
  });

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const preparePaidStart = Effect.fnUntraced(function* (input: unknown) {
    const request = yield* decode(input).pipe(
      Effect.mapError((cause) => new InvalidPaidStart({ cause: Redacted.make(cause) })),
    );
    const destinations = yield* approveCheckout(policy, request);
    const { forceCheckout = false } = request;
    const selection = yield* captureSelection(
      request,
      forceCheckout && Option.isNone(destinations),
    );
    if (selection._tag !== "Prepare") return selection;
    const preparation = yield* provider.prepare(
      selection.customer,
      selection.terms.currency,
      forceCheckout,
      destinations,
    );
    return yield* bindPayment(selection, preparation);
  });

  // @lat: [[subscription#New subscriptions#Plan selection]]
  const captureSelection = Effect.fnUntraced(function* (
    request: typeof Command.Type,
    missingDestinations: boolean,
  ) {
    const { customerId, planId } = request;
    const plans = yield* decodePlansEffect(declarations);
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
        const nativeId = owner.id;
        bound = Option.some(nativeId);
        const occupied = yield* occupiedPlans(tx, tables, nativeId);
        const existing = Array.findFirst(occupied, ({ version }) => version.planId === planId);
        if (Option.isSome(existing)) {
          const { subscription } = existing.value;
          const terms = yield* Effect.fromResult(existingTerms(existing.value, request));
          if (subscription.phase === "pending") attemptedId = Option.some(subscription.id);
          const existingStart = yield* resumeStart(tx, occupied, existing.value, terms.currency);
          if (existingStart._tag !== "Prepare") return existingStart;
          if (missingDestinations) return yield* new MissingCheckoutDestinations();
          return selectionForBinding(owner, planId, subscription, terms);
        }
        if (missingDestinations) return yield* new MissingCheckoutDestinations();
        const { subscription, cycle } = yield* insertSelection(tx, owner, occupied);
        attemptedId = Option.some(subscription.id);
        return selectionForBinding(owner, planId, subscription, { currency, ...cycle });
      });
    }

    function insertSelection(tx: JazzTransaction, owner: SynzaCustomer, occupied: Occupied) {
      return Effect.gen(function* () {
        const plan = Array.findFirst(plans, (item) => item.id === planId);
        if (Option.isNone(plan) || !plan.value.prices)
          return yield* new UnavailablePaidPlan({ planId });
        const prices = plan.value.prices;
        const cycle = yield* Effect.fromResult(selectCycle(prices, request));
        const source = yield* Effect.fromResult(
          startSource(occupied, planId, plan.value.group ?? null, currency),
        );
        const { offer: selected } = yield* selectVersion(tx, tables, plan.value, currency, (id) =>
          mappingReadiness(tx, id, prices, provider.mappings),
        );
        if (Option.isNone(selected)) return yield* new UnavailablePaidPlan({ planId });
        const subscription = yield* tx.insert(tables.synza_subscription, {
          customerId: owner.id,
          planVersionId: selected.value.planVersionId,
          sourceAssignmentId: Option.getOrNull(Option.map(source, (row) => row.id)),
          phase: "pending",
          timing: "immediate",
          billingInterval: cycle.interval,
          billingIntervalCount: cycle.intervalCount,
        });
        return { subscription, cycle };
      });
    }
  });

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const bindPayment = Effect.fnUntraced(function* (
    { publicCustomerId, planId, terms }: ReturnType<typeof selectionForBinding>,
    preparation: Option.Option<BindPayment<Checkout, Read, BindingError>>,
  ) {
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* selectionCustomer(tx, tables, publicCustomerId, Option.some(terms.customerId));
        const occupied = yield* occupiedPlans(tx, tables, terms.customerId);
        const selected = yield* Effect.fromOption(
          Array.findFirst(occupied, ({ subscription }) => matchesSelection(subscription, terms)),
          () => new PaidStartConflict({ planId }),
        );
        const existing = yield* resumeStart(tx, occupied, selected, terms.currency);
        if (existing._tag !== "Prepare") return existing;
        const bind = yield* Effect.fromOption(preparation, () => new MissingCheckoutDestinations());
        return yield* bind(tx, terms);
      }),
    ).pipe(
      Effect.mapError((error) =>
        acceptanceError(error, { stage: "binding", subscriptionId: terms.subscriptionId }),
      ),
    );
  });

  // @lat: [[subscription#Select the current Plan]]
  const resumeStart = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    occupied: Occupied,
    selected: Occupied[number],
    selectedCurrency: Currency,
  ) {
    const {
      subscription,
      version: { planId },
    } = selected;
    const { id: subscriptionId, phase } = subscription;
    if (phase === "accepted") {
      const hasSuccessor = occupied.some(
        ({ subscription: other }) =>
          other.sourceAssignmentId === subscriptionId && other.phase === "pending",
      );
      if (subscription.accessEndsAt || !isCurrentStart(subscription, hasSuccessor))
        return yield* new PaidStartConflict({ planId });
      return { _tag: "Current", subscriptionId } as const;
    }
    if (phase !== "pending") return yield* new PaidStartConflict({ planId });
    yield* Effect.fromResult(verifySource(occupied, selected, selectedCurrency));
    const route = yield* provider.binding(tx, subscription.customerId, subscriptionId);
    if (Option.isNone(route)) return { _tag: "Prepare" } as const;
    return route.value === "checkout"
      ? ({ _tag: "Continue", subscriptionId, route: "checkout" } as const)
      : ({ _tag: "Continue", subscriptionId, route: "direct" } as const);
  });

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const verifyPayment = Effect.fnUntraced(function* (selection: DirectSelection<Read>) {
    const { subscriptionId } = selection;
    const directError = <E>(error: E) =>
      error instanceof AcceptanceUnknown
        ? new DirectAcceptanceUnknown({ subscriptionId, cause: error.cause })
        : error;
    for (let attempt = 0; ; attempt++) {
      const read =
        attempt === 0 && selection._tag === "Dispatch"
          ? selection.send
          : provider.continueDirect(subscriptionId);
      const evidence = yield* read.pipe(Effect.mapError(directError));
      if (evidence._tag === "Current") return { _tag: "Accepted" } as const;
      const result = yield* Effect.exit(
        billingTransaction(db, (tx) => completePaidStart(tx, tables, evidence)),
      );
      if (StaleObservation.shouldRefresh(result, attempt)) continue;
      return yield* result.pipe(Effect.mapError(directError));
    }
  });

  return { startPaidPlan, preparePaidStart };
}

function selectionForBinding(
  customer: SynzaCustomer,
  planId: string,
  subscription: SynzaSubscription,
  cycle: Pick<StartTerms, "interval" | "intervalCount" | "currency">,
) {
  return {
    _tag: "Prepare",
    customer,
    publicCustomerId: customer.customerId,
    planId,
    terms: {
      subscriptionId: subscription.id,
      customerId: customer.id,
      planVersionId: subscription.planVersionId,
      sourceAssignmentId: subscription.sourceAssignmentId,
      ...cycle,
    },
  } as const;
}

function existingTerms({ subscription, version }: Occupied[number], request: typeof Command.Type) {
  return Result.gen(function* () {
    const { planId } = request;
    if (
      subscription.timing !== "immediate" ||
      !version.priceCurrency ||
      !isPriceList(version.prices)
    )
      return yield* Result.fail(new PaidStartConflict({ planId }));
    const cycle = yield* selectCycle(version.prices, request);
    if (
      subscription.billingInterval !== cycle.interval ||
      subscription.billingIntervalCount !== cycle.intervalCount
    )
      return yield* Result.fail(new PaidStartConflict({ planId }));
    return { currency: version.priceCurrency, ...cycle };
  });
}

// @lat: [[subscription#Subscription results]]
function paymentResult<Action>(subscriptionId: string, outcome: DirectOutcome<Action>) {
  return Match.valueTags(outcome, {
    Accepted: () => Effect.succeed({ status: "accepted", paymentUrl: null } as const),
    Pending: () => Effect.succeed({ status: "pending", paymentUrl: null } as const),
    Closed: () => Effect.fail(new ClosedStart({ subscriptionId })),
    HostedInvoice: ({ invoice }) =>
      Effect.succeed({
        status: "interaction_required",
        paymentUrl: null,
        invoice,
        requiredAction: null,
      } as const),
    Authentication: ({ requiredAction }) =>
      Effect.succeed({
        status: "interaction_required",
        paymentUrl: null,
        invoice: null,
        requiredAction,
      } as const),
    NoContinuation: ({ invoiceId }) =>
      Effect.fail(new PaymentRequired({ subscriptionId, invoiceId })),
    FinalizationFailed: ({ invoiceId }) =>
      Effect.fail(
        new FinalizationFailed({ subscriptionId, invoiceId, action: "correct_finalization" }),
      ),
  });
}

function acceptanceError<E>(error: E | AcceptanceUnknown, context: AcceptanceContext) {
  return error instanceof AcceptanceUnknown
    ? new PaidStartAcceptanceUnknown({ ...context, cause: error.cause })
    : error;
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
function selectCycle(prices: NonNullable<Plan["prices"]>, request: typeof Command.Type) {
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
const decode = Schema.decodeUnknownEffect(Command, { onExcessProperty: "error" });
type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_plan_version"
  | "synza_plan_feature"
  | "synza_entitlement"
  | "synza_activity_log"
>;
type DirectRead<Action, E, F> = Effect.Effect<
  { readonly _tag: "Current" } | (DirectEvidence<Action, F> & { readonly _tag: "Verified" }),
  E
>;
type DirectDispatch<Read> = {
  readonly _tag: "Dispatch";
  readonly route: "direct";
  readonly subscriptionId: string;
  readonly send: Read;
};
type DirectSelection<Read> =
  | DirectDispatch<Read>
  | { readonly _tag: "Continue"; readonly subscriptionId: string };
interface StartProvider<Checkout, Read, BindingError, RouteError> {
  readonly mappings: AcceptedMappings;
  readonly continueDirect: (subscriptionId: string) => Read;
  readonly binding: (
    tx: JazzTransaction,
    customerId: string,
    subscriptionId: string,
  ) => Effect.Effect<Option.Option<"direct" | "checkout">, BindingError>;
  readonly prepare: (
    customer: SynzaCustomer,
    currency: Currency,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) => Effect.Effect<Option.Option<BindPayment<Checkout, Read, BindingError>>, RouteError>;
}
type BindPayment<Checkout, Read, E> = (
  tx: JazzTransaction,
  target: StartTerms,
) => Effect.Effect<({ readonly _tag: "Dispatch" } & Checkout) | DirectDispatch<Read>, E>;
class DirectAcceptanceUnknown extends Data.TaggedError("DirectAcceptanceUnknown")<{
  subscriptionId: string;
  cause: AcceptanceUnknown["cause"];
}> {}
class InvalidPaidStart extends Data.TaggedError("InvalidPaidStart")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
class PaymentRequired extends Data.TaggedError("PaymentRequired")<{
  subscriptionId: string;
  invoiceId: string;
}> {}
class ClosedStart extends Data.TaggedError("ClosedStart")<{ subscriptionId: string }> {}
class FinalizationFailed extends Data.TaggedError("FinalizationFailed")<{
  subscriptionId: string;
  invoiceId: string;
  action: "correct_finalization";
}> {}
class InvalidBillingCycle extends Data.TaggedError("InvalidBillingCycle")<{ planId: string }> {}
class UnavailablePaidPlan extends Data.TaggedError("UnavailablePaidPlan")<{ planId: string }> {}
class MissingCheckoutDestinations extends Data.TaggedError("MissingCheckoutDestinations") {}
type AcceptanceContext =
  | { readonly stage: "selection"; readonly subscriptionId: Option.Option<string> }
  | { readonly stage: "binding"; readonly subscriptionId: string };
const PaidStartAcceptanceUnknown = Data.TaggedError("PaidStartAcceptanceUnknown")<
  AcceptanceContext & { readonly cause: AcceptanceUnknown["cause"] }
>;
