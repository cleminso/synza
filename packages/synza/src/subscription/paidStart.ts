/* Prepare one paid Start and accept its verified payment. */
import { Array, Data, Effect, Match, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { approve } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  SynzaCustomer,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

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

type Route = "direct" | "checkout";
type Payment<Action, E> = Effect.Effect<
  { readonly _tag: "Current" } | (StartEvidence<Action, E> & { readonly _tag: "Verified" }),
  E
>;
interface Dispatch<Action, E> {
  readonly _tag: "Dispatch";
  readonly subscriptionId: string;
  readonly route: Route;
  readonly send: Payment<Action, E>;
}
type BindRoute<Action, E, PrepareError> = (
  tx: JazzTransaction,
) => Effect.Effect<Dispatch<Action, E>, PrepareError>;
export type BoundRoute<E> = (
  tx: JazzTransaction,
  customerId: string,
  subscriptionId: string,
) => Effect.Effect<Option.Option<Route>, E>;
export interface SubscriptionProvider<
  Action,
  PaymentError,
  ReadError = PaymentError,
  PrepareError = PaymentError,
> {
  readonly boundRoute: BoundRoute<ReadError>;
  readonly prepareRoute: (
    customer: SynzaCustomer,
    terms: StartTerms,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) => Effect.Effect<Option.Option<BindRoute<Action, PaymentError, PrepareError>>, PrepareError>;
  readonly continuePayment: (route: Route, subscriptionId: string) => Payment<Action, PaymentError>;
}
type PaymentContext<Action, E, ReadError = unknown, PrepareError = unknown> = Pick<
  BillingContext,
  "db" | "tables" | "notify"
> & {
  readonly provider: {
    readonly subscription: SubscriptionProvider<Action, E, ReadError, PrepareError>;
  };
};

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const bindPayment = Effect.fnUntraced(function* <Action, E, ReadError, PrepareError>(
  ctx: PaymentContext<Action, E, ReadError, PrepareError>,
  { customer, planId, terms }: ReturnType<typeof selectionForBinding>,
  forceCheckout: boolean,
  destinations: Option.Option<CheckoutDestinations>,
) {
  const { db, tables, provider } = ctx;
  const preparation = yield* provider.subscription.prepareRoute(
    customer,
    terms,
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
      const existing = yield* resumeStart(
        tx,
        provider.subscription.boundRoute,
        occupied,
        selected,
        terms.currency,
      );
      if (existing._tag !== "Prepare") return existing;
      const bind = yield* Effect.fromOption(preparation, () => new MissingCheckoutDestinations());
      return yield* bind(tx);
    }),
  ).pipe(
    Effect.mapError((error) =>
      acceptanceError(error, { stage: "binding", subscriptionId: terms.subscriptionId }),
    ),
  );
});

// @lat: [[subscription#Select the current Plan]]
export const resumeStart = Effect.fnUntraced(function* <ReadError>(
  tx: JazzTransaction,
  boundRoute: BoundRoute<ReadError>,
  occupied: Occupied,
  selected: Occupied[number],
  selectedCurrency: Currency,
) {
  const { subscription } = selected;
  const { id: subscriptionId, phase } = subscription;
  if (phase !== "pending") return yield* currentStart(occupied, selected);
  yield* Effect.fromResult(verifySource(occupied, selected, selectedCurrency));
  const route = yield* boundRoute(tx, subscription.customerId, subscriptionId);
  if (Option.isNone(route)) return { _tag: "Prepare" } as const;
  return { _tag: "Continue", subscriptionId, route: route.value } as const;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const verifyPayment = Effect.fnUntraced(function* <Action, E>(
  { db, tables, provider, notify }: PaymentContext<Action, E>,
  selection:
    | Dispatch<Action, E>
    | { readonly _tag: "Continue"; readonly subscriptionId: string; readonly route: Route },
) {
  const { subscriptionId } = selection;
  const paymentError = <Failure>(error: Failure) =>
    error instanceof AcceptanceUnknown
      ? new PaymentAcceptanceUnknown({ subscriptionId, route: selection.route, cause: error.cause })
      : error;
  for (let attempt = 0; ; attempt++) {
    const read =
      attempt === 0 && selection._tag === "Dispatch"
        ? selection.send
        : provider.subscription.continuePayment(selection.route, subscriptionId);
    const evidence = yield* read.pipe(Effect.mapError(paymentError));
    if (evidence._tag === "Current") return { _tag: "Accepted" } as const;
    const result = yield* Effect.exit(
      billingTransaction(db, (tx) => completePaidStart(tx, tables, evidence)),
    );
    if (StaleObservation.shouldRefresh(result, attempt)) continue;
    const { outcome, activated } = yield* result.pipe(Effect.mapError(paymentError));
    if (activated && notify) yield* notify(evidence.terms.customerId);
    return outcome;
  }
});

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

class PaymentAcceptanceUnknown extends Data.TaggedError("PaymentAcceptanceUnknown")<{
  subscriptionId: string;
  route: Route;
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
