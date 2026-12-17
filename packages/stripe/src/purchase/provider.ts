/* Connect Synza purchases to Stripe payments. */
import { Data, Effect, Option, Redacted, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingTransaction, purchaseTerms } from "synza/provider";
import type {
  CheckoutDestinations,
  PurchaseProvider,
  PaymentRoute,
  PurchaseTerms,
} from "synza/provider";

import { validatedMappings } from "#catalog/provider.ts";
import { customerMapping, ensureCustomerLink } from "#customer/provider.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";

import { createIntent, createSession } from "./requests.ts";
import type { Payment as StripePayment, Links, Resources, locate } from "./requests.ts";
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
    return yield* paymentRoute(stripe, customerId, forceCheckout, destinations);
  });
  type Failure = Effect.Error<
    ReturnType<
      | typeof selectRoute
      | typeof recordRoute
      | typeof createIntent
      | typeof createSession
      | typeof retainPayment
      | typeof verifyPayment
      | typeof recordPayment
    >
  >;
  const provider: PurchaseProvider<StripeAuthenticationAction, Failure> = {
    selectRoute,
    recordRoute: (tx, terms, route) => recordRoute(tx, tables, terms, route),
    createDirectPayment: Effect.fnUntraced(function* (terms, route) {
      const payment = { terms, ...route };
      const created = yield* createIntent(stripe, payment);
      return yield* retainPayment(ctx, payment, created);
    }),
    createCheckout: Effect.fnUntraced(function* (terms, route) {
      const payment = { terms, ...route };
      const created = yield* createSession(stripe, payment);
      return yield* retainPayment(ctx, payment, created);
    }),
    verify: (purchaseId) => verifyPayment(ctx, purchaseId),
  };
  return provider;
}

// @lat: [[purchase#Buy a Plan]]
const recordRoute = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
  route: PaymentRoute,
) {
  const { customerId, purchaseId } = terms;
  const owner = yield* customerMapping(tx, tables, customerId);
  if (owner.stripeCustomerId !== route.customerRef)
    return yield* new PurchaseCustomerMappingConflict({
      reason: owner.stripeCustomerId ? "Changed" : "Missing",
      customerId,
    });
  yield* tx.insert(tables.synza_stripe_purchase, {
    purchaseId,
    paymentRoute: route.route,
  });
  if (route.route === "direct") return route;
  return { ...route, priceId: yield* priceFor(tx, tables, terms.planVersionId) };
});

// @lat: [[stripe#Operation identity and correlation]]
const retainPayment = Effect.fnUntraced(function* (
  { db, tables, stripe: client }: StripeContext,
  payment: Payment,
  created: Effect.Success<ReturnType<typeof createSession | typeof createIntent>>,
) {
  const { links } = created;
  yield* billingTransaction(db, (tx) => recordPayment(tx, tables, { ...payment, ...links })).pipe(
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
  if ("invalidIntent" in created && created.invalidIntent) return yield* created.invalidIntent;
  return yield* paymentEvidence(tables, client, { ...payment, ...links }, links, created.resources);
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
        customerRef: stripeCustomerId,
        sessionId: Option.fromNullishOr(current.stripeCheckoutSessionId),
        intentId: Option.fromNullishOr(current.stripePaymentIntentId),
      };
      if (route === "direct") return { ...payment, route } as const;
      const priceId = yield* priceFor(tx, tables, terms.planVersionId);
      return { ...payment, route, priceId } as const;
    }),
  );
  return yield* paymentEvidence(tables, client, payment, links, event?.resources);
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
const paymentEvidence = Effect.fnUntraced(function* (
  tables: Tables,
  client: StripeContext["stripe"],
  payment: Payment & Links,
  links: Links,
  resources?: Resources,
) {
  // Event references locate a purchase. Only retained links can bypass recovery.
  const observation = yield* observe(client, payment, links, resources);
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
    checkOwnership: (tx: JazzTransaction) => Effect.asVoid(checkOwnership(tx, tables, evidence)),
    record: (tx: JazzTransaction, alreadyAccepted: boolean) =>
      recordPayment(tx, tables, evidence, alreadyAccepted),
  };
});

// @lat: [[stripe#Operation identity and correlation]]
const checkOwnership = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  payment: Payment & Links,
) {
  const { purchaseId, customerId } = payment.terms;
  const current = yield* binding(tx, tables, purchaseId);
  const owner = yield* customerMapping(tx, tables, customerId);
  const sessionId = Option.getOrNull(payment.sessionId);
  // A webhook can bind the Intent before the Session creation response arrives.
  const intentId = Option.getOrElse(payment.intentId, () => current.stripePaymentIntentId);
  if (owner.stripeCustomerId !== payment.customerRef)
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
  return { current, sessionId, intentId };
});

// @lat: [[purchase#Accept payment]]
const recordPayment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  payment: (Payment & Links) | StripeEvidence,
  alreadyAccepted = false,
) {
  const { current, sessionId, intentId } = yield* checkOwnership(tx, tables, payment);
  // First settlement replaces provisional amounts. Later evidence only fills gaps.
  const amount = observedAmount(payment, current.amount, alreadyAccepted);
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

type StripeEvidence = Payment &
  Links & {
    readonly received: Option.Option<bigint>;
    readonly state: StripePaymentState;
  };

function observedAmount(
  payment: (Payment & Links) | StripeEvidence,
  current: bigint | null,
  alreadyAccepted: boolean,
) {
  if (!("state" in payment)) return current;
  if (alreadyAccepted && current !== null) return current;
  const received = Option.getOrNull(payment.received);
  return payment.state.status === "settled" ? received : (received ?? current);
}

const mismatch = (purchaseId: string, field: string, count?: number) =>
  new PaymentMismatch({ source: "binding", purchaseId, field, count });
