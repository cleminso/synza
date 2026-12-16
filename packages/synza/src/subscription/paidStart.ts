/* Prepare one paid Start and accept its verified payment. */
import { Array, Data, Effect, Match, Option } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { approve } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import type { AcceptedMappings } from "#catalog/selection.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { completePaidStart, StaleObservation } from "./completion.ts";
import type { StartEvidence, StartOutcome } from "./completion.ts";
import {
  currentStart,
  matchesSelection,
  occupiedPlans,
  StartConflict,
  selectionCustomer,
  verifySource,
} from "./occupancy.ts";
import type { Occupied, StartTerms } from "./occupancy.ts";

export function paidStarts<Action, BindingError, RouteError, ReadError, RecheckError>(
  db: JazzDb,
  tables: Tables,
  provider: StartProvider<StartRead<Action, ReadError, RecheckError>, BindingError, RouteError>,
) {
  type Read = StartRead<Action, ReadError, RecheckError>;

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const bindPayment = Effect.fnUntraced(function* (
    { customer, planId, terms }: ReturnType<typeof selectionForBinding>,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) {
    const preparation = yield* provider.prepare(
      customer,
      terms.currency,
      forceCheckout,
      destinations,
    );
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* selectionCustomer(tx, tables, customer.customerId, Option.some(terms.customerId));
        const occupied = yield* occupiedPlans(tx, tables, terms.customerId);
        const selected = yield* Effect.fromOption(
          Array.findFirst(occupied, ({ subscription }) => matchesSelection(subscription, terms)),
          () => new StartConflict({ planId }),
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
    const { subscription } = selected;
    const { id: subscriptionId, phase } = subscription;
    if (phase !== "pending") return yield* currentStart(occupied, selected);
    yield* Effect.fromResult(verifySource(occupied, selected, selectedCurrency));
    const route = yield* provider.binding(tx, subscription.customerId, subscriptionId);
    if (Option.isNone(route)) return { _tag: "Prepare" } as const;
    return { _tag: "Continue", subscriptionId, route: route.value } as const;
  });

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const verifyPayment = Effect.fnUntraced(function* (selection: PaymentSelection<Read>) {
    const { subscriptionId } = selection;
    const paymentError = <E>(error: E) =>
      error instanceof AcceptanceUnknown
        ? selection.route === "direct"
          ? new DirectAcceptanceUnknown({ subscriptionId, cause: error.cause })
          : new CheckoutAcceptanceUnknown({ subscriptionId, cause: error.cause })
        : error;
    for (let attempt = 0; ; attempt++) {
      const read =
        attempt === 0 && selection._tag === "Dispatch"
          ? selection.send
          : provider.continueStart(subscriptionId, selection.route);
      const evidence = yield* read.pipe(Effect.mapError(paymentError));
      if (evidence._tag === "Current") return { _tag: "Accepted" } as const;
      const result = yield* Effect.exit(
        billingTransaction(db, (tx) => completePaidStart(tx, tables, evidence)),
      );
      if (StaleObservation.shouldRefresh(result, attempt)) continue;
      return yield* result.pipe(Effect.mapError(paymentError));
    }
  });

  return { resumeStart, bindPayment, verifyPayment };
}

export function selectionForBinding(
  customer: SynzaCustomer,
  planId: string,
  subscription: SynzaSubscription,
  cycle: Pick<StartTerms, "interval" | "intervalCount" | "currency">,
) {
  return {
    _tag: "Prepare",
    customer,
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

// @lat: [[subscription#Subscription results]]
export function paymentResult<Action>(
  subscriptionId: string,
  outcome: StartOutcome<Action>,
  policy: Destinations,
) {
  return Match.valueTags(outcome, {
    // @lat: [[billingApi#Return destinations]]
    Checkout: Effect.fnUntraced(function* ({
      successUrl,
      cancelUrl,
      paymentUrl,
    }: Extract<StartOutcome<Action>, { _tag: "Checkout" }>) {
      yield* approve(policy, successUrl, "successUrl");
      yield* approve(policy, cancelUrl, "cancelUrl");
      return {
        status: "interaction_required",
        paymentUrl,
        invoice: null,
        requiredAction: null,
      } as const;
    }),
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

export function acceptanceError<E>(error: E | AcceptanceUnknown, context: AcceptanceContext) {
  return error instanceof AcceptanceUnknown
    ? new StartAcceptanceUnknown({ ...context, cause: error.cause })
    : error;
}

export type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_plan_version"
  | "synza_plan_feature"
  | "synza_entitlement"
  | "synza_activity_log"
>;
export type StartRead<Action, E, F> = Effect.Effect<
  { readonly _tag: "Current" } | (StartEvidence<Action, F> & { readonly _tag: "Verified" }),
  E
>;
type Dispatch<Read> = {
  readonly _tag: "Dispatch";
  readonly subscriptionId: string;
  readonly route: "direct" | "checkout";
  readonly send: Read;
};
type PaymentSelection<Read> =
  | Dispatch<Read>
  | {
      readonly _tag: "Continue";
      readonly subscriptionId: string;
      readonly route: "direct" | "checkout";
    };
export interface StartProvider<Read, BindingError, RouteError> {
  readonly mappings: AcceptedMappings;
  readonly continueStart: (subscriptionId: string, route: "direct" | "checkout") => Read;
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
  ) => Effect.Effect<Option.Option<BindPayment<Read, BindingError>>, RouteError>;
}
type BindPayment<Read, E> = (
  tx: JazzTransaction,
  target: StartTerms,
) => Effect.Effect<Dispatch<Read>, E>;
class CheckoutAcceptanceUnknown extends Data.TaggedError("CheckoutAcceptanceUnknown")<{
  subscriptionId: string;
  cause: AcceptanceUnknown["cause"];
}> {}
class DirectAcceptanceUnknown extends Data.TaggedError("DirectAcceptanceUnknown")<{
  subscriptionId: string;
  cause: AcceptanceUnknown["cause"];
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
export class MissingCheckoutDestinations extends Data.TaggedError("MissingCheckoutDestinations") {}
type AcceptanceContext =
  | { readonly stage: "selection"; readonly subscriptionId: Option.Option<string> }
  | { readonly stage: "binding"; readonly subscriptionId: string };
const StartAcceptanceUnknown = Data.TaggedError("StartAcceptanceUnknown")<
  AcceptanceContext & { readonly cause: AcceptanceUnknown["cause"] }
>;
