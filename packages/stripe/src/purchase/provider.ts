/* Connect Synza purchases to Stripe payments. */
import { Data, Effect, Option, Redacted, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingTransaction, purchaseTerms } from "synza/provider";
import type { CheckoutDestinations, PurchaseProvider, PurchaseTerms } from "synza/provider";

import { validatedMappings } from "#catalog/provider.ts";
import { customerMapping, ensureCustomerLink } from "#customer/provider.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { DispatchRoute } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";

import { dispatch } from "./requests.ts";
import type { Payment as StripePayment, Links, locate } from "./requests.ts";
import { observe, PaymentMismatch } from "./verification.ts";
import type { StripePaymentState } from "./verification.ts";

type Tables = StripeContext["tables"];
type Payment = StripePayment & { readonly terms: PurchaseTerms };

export function purchaseProvider(ctx: StripeContext) {
  const { db, tables, stripe } = ctx;
  // @lat: [[stripe#Payment route selection]]
  const selectRoute = Effect.fnUntraced(function* (
    owner: SynzaCustomer,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) {
    const customerId = yield* ensureCustomerLink(db, tables, stripe, owner);
    const selected = yield* paymentRoute(stripe, customerId, forceCheckout, destinations);
    return Option.map(selected, (route) => preparePayment.bind(null, ctx, route));
  });
  const verify = (purchaseId: string) => verifyPayment(ctx, purchaseId);
  type RouteError = Effect.Error<
    ReturnType<typeof selectRoute | typeof preparePayment | typeof sendPayment>
  >;
  type VerifyError = Effect.Error<ReturnType<typeof verify | typeof reconcile>>;
  const provider: PurchaseProvider<StripeAuthenticationAction, VerifyError, RouteError> = {
    selectRoute,
    verify,
  };
  return provider;
}

// @lat: [[purchase#Buy a Plan]]
const preparePayment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  route: DispatchRoute,
  tx: JazzTransaction,
  terms: PurchaseTerms,
) {
  const { tables } = ctx;
  const { customerId, purchaseId } = terms;
  const owner = yield* customerMapping(tx, tables, customerId);
  if (owner.stripeCustomerId !== route.stripeCustomerId)
    return yield* new PurchaseCustomerMappingConflict({
      reason: owner.stripeCustomerId ? "Changed" : "Missing",
      customerId,
    });
  let payment: Payment & DispatchRoute;
  if (route.route === "direct") payment = { terms, ...route };
  else {
    const stripePriceId = yield* priceFor(tx, tables, terms.planVersionId);
    payment = { terms, ...route, stripePriceId };
  }
  yield* tx.insert(tables.synza_stripe_purchase, {
    purchaseId,
    paymentRoute: route.route,
  });
  return { send: sendPayment(ctx, payment) };
});

const sendPayment = Effect.fnUntraced(function* (
  { db, tables, stripe: client }: StripeContext,
  payment: Payment & DispatchRoute,
) {
  const { links, invalidIntent } = yield* dispatch(client, payment);
  yield* billingTransaction(db, (tx) =>
    reconcile(tx, tables, { ...payment, ...links }, "record"),
  ).pipe(
    Effect.mapError(
      (error) =>
        new PaymentLinksFailed({
          purchaseId: payment.terms.purchaseId,
          links,
          outcome: error._tag === "AcceptanceUnknown" ? "unknown" : "not_saved",
          cause: Redacted.make(error),
        }),
    ),
  );
  if (invalidIntent) return yield* invalidIntent;
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
export const verifyPayment = Effect.fnUntraced(function* (
  { db, tables, stripe: client }: StripeContext,
  source: string | Effect.Success<ReturnType<typeof locate>>,
) {
  const event = typeof source === "string" ? undefined : source;
  const links = event?.links ?? { sessionId: Option.none(), intentId: Option.none() };
  const payment = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const purchaseId =
        typeof source === "string"
          ? source
          : yield* attribution(tx, tables, source.purchaseId, links);
      const row = yield* tx.one(tables.synza_purchase.where({ id: purchaseId }));
      const purchase = yield* Effect.fromOption(row, () => mismatch(purchaseId, "purchase record"));
      const terms = yield* purchaseTerms(tx, tables, purchase);
      const current = yield* binding(tx, tables, purchaseId);
      const { stripeCustomerId } = yield* customerMapping(tx, tables, terms.customerId);
      if (!stripeCustomerId)
        return yield* new PurchaseCustomerMappingConflict({
          customerId: terms.customerId,
          reason: "Missing",
        });
      const route = current.paymentRoute;
      if (Option.isSome(links.sessionId) && route !== "checkout")
        return yield* mismatch(purchaseId, "paymentRoute");
      const payment = {
        terms,
        stripeCustomerId,
        sessionId: Option.fromNullishOr(current.stripeCheckoutSessionId),
        intentId: Option.fromNullishOr(current.stripePaymentIntentId),
      };
      if (route === "direct") return { ...payment, route } as const;
      const stripePriceId = yield* priceFor(tx, tables, terms.planVersionId);
      return { ...payment, route, stripePriceId } as const;
    }),
  );
  // Event references locate a purchase. Only retained links can bypass recovery.
  const observation = yield* observe(client, payment, links, event?.resources);
  const { purchaseId } = payment.terms;
  const { sessionId, intentId } = links;
  if (Option.isSome(sessionId) && !Option.contains(observation.sessionId, sessionId.value))
    return yield* mismatch(purchaseId, "stripeCheckoutSessionId");
  if (Option.isSome(intentId) && !Option.contains(observation.intentId, intentId.value))
    return yield* mismatch(purchaseId, "stripePaymentIntentId");
  const evidence = { ...payment, ...observation };
  return {
    terms: payment.terms,
    state: observation.state,
    reconcile: (tx: JazzTransaction, mode: Reconciliation) => reconcile(tx, tables, evidence, mode),
  };
});

// @lat: [[stripe#Operation identity and correlation]]
const reconcile = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  payment: (Payment & Links) | StripeEvidence,
  mode: Reconciliation,
) {
  const { purchaseId, customerId } = payment.terms;
  const current = yield* binding(tx, tables, purchaseId);
  const owner = yield* customerMapping(tx, tables, customerId);
  const sessionId = Option.getOrNull(payment.sessionId);
  // A webhook can bind the Intent before the Session creation response arrives.
  const intentId = Option.getOrElse(payment.intentId, () => current.stripePaymentIntentId);
  if (owner.stripeCustomerId !== payment.stripeCustomerId)
    return yield* mismatch(purchaseId, "stripeCustomerId");
  if (current.paymentRoute !== payment.route) return yield* mismatch(purchaseId, "paymentRoute");
  if (current.stripeCheckoutSessionId && current.stripeCheckoutSessionId !== sessionId)
    return yield* mismatch(purchaseId, "stripeCheckoutSessionId");
  if (current.stripePaymentIntentId && current.stripePaymentIntentId !== intentId)
    return yield* mismatch(purchaseId, "stripePaymentIntentId");
  yield* attribution(tx, tables, Option.some(purchaseId), {
    sessionId: payment.sessionId,
    intentId: Option.fromNullishOr(intentId),
  });
  if (mode === "validate") return;

  // @lat: [[purchase#Accept payment]]
  // First settlement replaces provisional amounts. Later evidence only fills gaps.
  const amount = observedAmount(payment, current.amount, mode);
  if (
    current.stripeCheckoutSessionId === sessionId &&
    current.stripePaymentIntentId === intentId &&
    current.amount === amount
  )
    return;
  yield* tx.update(tables.synza_stripe_purchase, current.id, {
    stripeCheckoutSessionId: sessionId,
    stripePaymentIntentId: intentId,
    amount,
  });
});

const binding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  purchaseId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_purchase.where({ purchaseId }));
  if (rows.length !== 1) return yield* mismatch(purchaseId, "Stripe binding", rows.length);
  return rows[0];
});

// @lat: [[stripe#Operation identity and correlation]]
const attribution = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  purchaseId: Option.Option<string>,
  links: Links,
) {
  const sessionId = Option.getOrNull(links.sessionId);
  const intentId = Option.getOrNull(links.intentId);
  const rows = tables.synza_stripe_purchase;
  const sessions = sessionId
    ? yield* tx.all(rows.where({ stripeCheckoutSessionId: sessionId }))
    : [];
  const intents = intentId ? yield* tx.all(rows.where({ stripePaymentIntentId: intentId })) : [];
  const matches = [...sessions, ...intents];
  const reference = Option.orElse(purchaseId, () => Option.fromUndefinedOr(matches[0]?.purchaseId));
  const conflict = (reason: PaymentReferenceConflict["reason"]) =>
    new PaymentReferenceConflict({ reason, links, purchaseId: reference });
  if (Option.isNone(reference)) return yield* conflict("Missing");
  const owner = reference.value;
  if (!validId(owner)) return yield* conflict("Invalid");
  if (matches.some((row) => row.purchaseId !== owner)) return yield* conflict("Conflicting");
  return owner;
});

const priceFor = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  planVersionId: string,
) {
  const { rows: prices } = yield* validatedMappings(tx, tables, planVersionId);
  if (prices.length !== 1 || prices[0].billingInterval !== "once")
    return yield* new InvalidPurchasePrice({ planVersionId, count: prices.length });
  return prices[0].stripePriceId;
});

class PaymentReferenceConflict extends Data.TaggedError("PaymentReferenceConflict")<{
  reason: "Missing" | "Invalid" | "Conflicting";
  links: Links;
  purchaseId: Option.Option<string>;
}> {}
class InvalidPurchasePrice extends Data.TaggedError("InvalidPurchasePrice")<{
  planVersionId: string;
  count: number;
}> {}
class PurchaseCustomerMappingConflict extends Data.TaggedError("PurchaseCustomerMappingConflict")<{
  customerId: string;
  reason: "Missing" | "Changed";
}> {}
class PaymentLinksFailed<E> extends Data.TaggedError("PaymentLinksFailed")<{
  purchaseId: string;
  outcome: "unknown" | "not_saved";
  cause: Redacted.Redacted<E>;
  links: Links;
}> {}
const validId = Schema.is(Schema.String.check(Schema.isUUID()));

type Reconciliation = "validate" | "record" | "backfill";
type StripeEvidence = Payment &
  Links & {
    readonly received: Option.Option<bigint>;
    readonly state: StripePaymentState;
  };

function observedAmount(
  payment: (Payment & Links) | StripeEvidence,
  current: bigint | null,
  mode: "record" | "backfill",
) {
  if (!("state" in payment)) return current;
  if (mode === "backfill" && current !== null) return current;
  const received = Option.getOrNull(payment.received);
  return payment.state.status === "settled" ? received : (received ?? current);
}

const mismatch = (purchaseId: string, field: string, count?: number) =>
  new PaymentMismatch({ source: "binding", purchaseId, field, count });
