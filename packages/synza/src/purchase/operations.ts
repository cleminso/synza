/* Reserve a one-time agreement before dispatch and inspect only the original payment on replay. */
import { Data, Effect, Option, Predicate, Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { commands } from "#api/commands.ts";
import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations } from "#api/destinations.ts";
import { PaymentRequired } from "#api/failure.ts";
import { defineEndpoint } from "#api/http.ts";
import { notifyAccepted } from "#api/notifications.ts";
import type { Handlers } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import { resolvePurchaseOffer } from "#catalog/offers.ts";
import type { PurchaseOffer } from "#catalog/offers.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import type { Observations } from "#customer/subscriptions.ts";
import { isValidMeteredLimit } from "#entitlement/allocations.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  SynzaCustomer,
  SynzaPurchase,
  SynzaPurchaseInteraction,
} from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { acceptCommandPayment } from "./acceptance.ts";
import type { Payment } from "./acceptance.ts";
import { InvalidPurchaseInput, readCommand, readRequest } from "./contracts.ts";
import { purchaseAgreement, purchaseLimit, purchaseTerms, totalCents } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

export const purchase = Object.assign(
  defineOperation(readCommand)(
    Effect.fnUntraced(function* <A, E>(ctx: PurchaseContext<A, E>, input: PurchaseCommand) {
      const destinations = yield* approveCheckout(ctx.destinations, input);
      return yield* executePurchase(ctx, input, destinations);
    }),
  ),
  defineEndpoint({
    command: commands.purchase,
    input: readRequest,
    execute: (ctx, input, { caller, destinations }) =>
      executePurchase(ctx, input, destinations, caller.customer.id),
  }),
);

// @lat: [[purchase#Buy a Plan]]
const executePurchase = Effect.fnUntraced(function* <A, E>(
  ctx: PurchaseContext<A, E>,
  input: PurchaseCommand,
  destinations: Destinations,
  synzaCustomerId?: string,
) {
  const work = yield* preparePurchase(ctx, input, destinations, synzaCustomerId);
  const { purchaseId } = work;
  if (work.kind === "accepted") return acceptedResult(purchaseId);

  return yield* Effect.gen(function* () {
    const payment = yield* work.payment;
    const { accepted, occurrence } = yield* acceptCommandPayment(
      ctx,
      input.customerId,
      work,
      payment,
    );
    if (occurrence) yield* notifyAccepted(ctx, { purchase: occurrence });
    if (accepted) return acceptedResult(purchaseId);
    return yield* paymentResult(ctx.destinations, payment);
  }).pipe(Effect.mapError((error) => withPurchaseId(input, purchaseId, error)));
});

// @lat: [[purchase#Payment interaction]]
const preparePurchase = Effect.fnUntraced(function* <A, E>(
  ctx: PurchaseContext<A, E>,
  input: PurchaseCommand,
  destinations: Destinations,
  synzaCustomerId?: string,
) {
  const { db, tables, provider } = ctx;
  const { customerId, requestId, interaction = "interactive" } = input;
  const quantity = BigInt(input.quantity ?? 1);
  let attemptedId: string | undefined;

  const initial = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const intent = yield* resolveIntent(tx);
      if (intent.kind !== "new") return intent;
      const { customer, planId } = intent;
      const offer = yield* admitOffer(tx, ctx, customerId, planId, quantity);
      if (interaction === "hosted" && Option.isNone(destinations))
        return yield* new InvalidPurchaseInput({ field: "destinations" });
      const selection = yield* provider.purchase.eligibleRoute(tx, {
        customer,
        interaction,
        destinations,
        totalAmountCents: totalCents(offer.unitAmountCents, quantity),
      });
      if ("resolve" in selection)
        return { kind: "eligibility", offer, resolve: selection.resolve } as const;
      return yield* reserve(tx, intent, offer, selection);
    }),
  ).pipe(Effect.mapError(preparationFailure));
  if (initial.kind !== "eligibility") return initial;

  const route = yield* initial.resolve;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const intent = yield* resolveIntent(tx);
      if (intent.kind !== "new") return intent;
      return yield* reserve(tx, intent, initial.offer, route);
    }),
  ).pipe(Effect.mapError(preparationFailure));

  // Recheck mutable identity and competing reservations after provider I/O and on conflicts.
  function* resolveIntent(tx: JazzTransaction) {
    attemptedId = undefined;
    const customer = Option.getOrUndefined(
      yield* tx.one(tables.synza_customer.where({ customerId })),
    );
    synzaCustomerId ??= customer?.id;
    if (customer?.id !== synzaCustomerId) return yield* new ChangedCustomer({ customerId });
    if (!customer) return yield* new PurchaseResourceNotFound({ customerId });

    const { purchaseId, planId } = input;
    if (purchaseId || requestId) {
      const key = purchaseId ? { id: purchaseId } : { requestId };
      const existing = yield* tx.one(
        tables.synza_purchase.where({ synzaCustomerId: customer.id, ...key }),
      );
      if (Option.isSome(existing))
        return yield* continuePurchase(tx, ctx, existing.value, input, quantity);
    }
    if (!planId) return yield* new PurchaseResourceNotFound({ customerId, purchaseId });
    return { kind: "new", customer, planId } as const;
  }

  function* reserve(
    tx: JazzTransaction,
    { customer, planId }: { customer: SynzaCustomer; planId: string },
    offer: PurchaseOffer,
    selection: PaymentRoute,
  ) {
    const { route } = selection;
    if (route === "unavailable") {
      if (interaction !== "unattended")
        return yield* new InvalidPurchaseInput({ field: "destinations" });
      if (!requestId) return yield* new PaymentRequired({});
    }
    if (
      (interaction === "unattended" && route === "hosted") ||
      (interaction === "hosted" && route === "direct")
    )
      return yield* new PaymentRequired({});

    const row = yield* tx.insert(tables.synza_purchase, {
      synzaCustomerId: customer.id,
      requestId: requestId ?? null,
      planVersionId: offer.planVersionId,
      quantity,
      interaction,
      route,
    });
    const purchaseId = row.id;
    attemptedId = purchaseId;
    // Only the accepted creator can dispatch. A named refusal must also commit.
    const payment =
      selection.route === "unavailable"
        ? Effect.fail(new PaymentRequired({ purchaseId }))
        : Effect.suspend(() =>
            provider.purchase.pay(
              purchaseAgreement(row, planId, offer),
              selection,
              offer.providerPriceId,
            ),
          );
    return { kind: "payment", purchaseId, payment, inclusions: offer.inclusions } as const;
  }

  function preparationFailure<F>(error: F) {
    if (!(error instanceof AcceptanceUnknown) || !input.planId) return error;
    return new PreparationUnknown({
      customerId,
      planId: input.planId,
      purchaseId: attemptedId,
      cause: error.cause,
    });
  }
});

// @lat: [[purchase#Grant access or units]]
const admitOffer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: Parameters<typeof resolvePurchaseOffer>[1],
  customerId: string,
  planId: string,
  quantity: bigint,
) {
  const offer = yield* resolvePurchaseOffer(tx, ctx, planId).pipe(
    Effect.catchTags({
      OfferUnavailable: () => Effect.fail(new PurchaseResourceNotFound({ customerId, planId })),
      InvalidOfferSelection: () => Effect.fail(new InvalidPurchaseInput({ field: "planId" })),
    }),
  );
  if (
    (quantity !== 1n && !offer.allowQuantity) ||
    offer.inclusions.some(({ limit }) => {
      const effective = purchaseLimit(limit, quantity);
      return effective !== null && !isValidMeteredLimit(effective);
    })
  )
    return yield* new InvalidPurchaseInput({ field: "quantity" });
  return offer;
});

// @lat: [[purchase#Handle uncertain payment]]
const continuePurchase = Effect.fnUntraced(function* <A, E>(
  tx: JazzTransaction,
  ctx: PurchaseContext<A, E>,
  row: SynzaPurchase,
  input: PurchaseCommand,
  quantity: bigint,
) {
  const purchaseId = row.id;
  if (input.interaction !== undefined && input.interaction !== row.interaction)
    return yield* new PurchaseConflict({ purchaseId });

  // Accepted request IDs still need a terms check. A Purchase ID already identifies the agreement.
  const accepted = { kind: "accepted", purchaseId } as const;
  if (row.acceptedAt && input.purchaseId) return accepted;
  const terms = yield* purchaseTerms(tx, ctx.tables, row);
  if (input.planId && (terms.planId !== input.planId || terms.quantity !== quantity))
    return yield* new PurchaseConflict({ purchaseId });
  if (row.acceptedAt) return accepted;
  if (row.route === "unavailable") return yield* new PaymentRequired({ purchaseId });

  const payment = yield* ctx.provider.purchase
    .inspect(tx, terms)
    .pipe(Effect.mapError((cause) => withPurchaseId(input, purchaseId, cause)));
  return { kind: "payment", purchaseId, payment, inclusions: undefined } as const;
});

// @lat: [[purchase#Purchase results]]
const paymentResult = Effect.fnUntraced(function* <A, E>(
  destinations: BillingContext["destinations"],
  { state, terms }: Payment<A, E>,
) {
  const { purchaseId } = terms;
  if (state.status === "pending")
    return { purchaseId, status: "pending", paymentUrl: null } as const;
  if (terms.interaction === "unattended") return yield* new PaymentRequired({ purchaseId });
  if (state.status === "checkout" && terms.route === "hosted") {
    yield* approveCheckout(destinations, state.destinations);
    return { purchaseId, status: "interaction_required", paymentUrl: state.url } as const;
  }
  if (state.status === "authentication" && terms.route === "direct")
    return {
      purchaseId,
      status: "interaction_required",
      paymentUrl: null,
      requiredAction: state.action,
    } as const;
  return yield* new PaymentRequired({ purchaseId });
});

const acceptedResult = (purchaseId: string) =>
  ({ purchaseId, status: "accepted", paymentUrl: null }) as const;

function withPurchaseId<E>(input: PurchaseCommand, purchaseId: string, cause: E) {
  if (input.purchaseId) return cause;
  if (Predicate.hasProperty(cause, "purchaseId") && cause.purchaseId === purchaseId) return cause;
  return new PurchaseContinuationFailed({ purchaseId, cause: Redacted.make(cause) });
}

type PurchaseCommand = Effect.Success<ReturnType<typeof readCommand>>;
type PurchaseContext<A, E> = Pick<BillingContext, "db" | "tables" | "catalog" | "destinations"> & {
  readonly on?: Handlers | undefined;
  provider: {
    purchase: PurchaseProvider<A, E>;
    catalog: Pick<CatalogProvider, "mappings">;
    subscription: { readonly observations: Observations };
  };
};
type Destinations = Option.Option<CheckoutDestinations>;
export type PaymentRoute =
  | { readonly route: "unavailable" }
  | {
      readonly route: "direct";
      readonly providerCustomerId: string;
      readonly providerPaymentMethodId: string;
    }
  | (CheckoutDestinations & { readonly route: "hosted"; readonly providerCustomerId: string });
type EligibilityRequest = {
  customer: SynzaCustomer;
  /** Commercial total in cents. */
  totalAmountCents: bigint;
  interaction: SynzaPurchaseInteraction;
  destinations: Destinations;
};
export interface PurchaseProvider<Action, E> {
  /** Read local facts in tx. Defer remote eligibility checks to resolve. */
  readonly eligibleRoute: (
    tx: JazzTransaction,
    request: EligibilityRequest,
  ) => Effect.Effect<PaymentRoute | { resolve: Effect.Effect<PaymentRoute, E> }, E>;
  /** Core calls pay only after the new reservation is confirmed. */
  readonly pay: (
    terms: PurchaseTerms,
    route: Exclude<PaymentRoute, { route: "unavailable" }>,
    providerPriceId: string,
  ) => Effect.Effect<Payment<Action, E>, E>;
  /** Read local references in tx. The returned Effect runs outside tx and must not collect. */
  readonly inspect: (
    tx: JazzTransaction,
    terms: PurchaseTerms,
  ) => Effect.Effect<Effect.Effect<Payment<Action, E>, E>, E>;
}

class PurchaseResourceNotFound extends Data.TaggedError("PurchaseResourceNotFound")<{
  customerId: string;
  planId?: string;
  purchaseId?: string;
}> {}
class ChangedCustomer extends Data.TaggedError("ChangedCustomer")<{ customerId: string }> {}
class PurchaseConflict extends Data.TaggedError("PurchaseConflict")<{
  purchaseId: string;
}> {}

class PreparationUnknown extends Data.TaggedError("PurchaseOutcomeUnknown")<{
  customerId: string;
  cause: Redacted.Redacted<unknown>;
  planId: string;
  purchaseId: string | undefined;
}> {
  readonly stage = "preparation";
}
export class PurchaseContinuationFailed<E> extends Data.TaggedError("PurchaseContinuationFailed")<{
  purchaseId: string;
  cause: Redacted.Redacted<E>;
}> {}
