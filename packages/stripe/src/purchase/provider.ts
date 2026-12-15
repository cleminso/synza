/* Connect Synza purchases to Stripe payments. */
import { Data, Effect, Option, Redacted, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingTransaction } from "synza/jazz";
import { purchaseTerms } from "synza/plugin";
import type { PaymentState, PurchaseTerms } from "synza/plugin";

import { readMappings, validatedMappings } from "#catalog/provider.ts";
import { customerMapping, ensureCustomerLink } from "#customer/provider.ts";
import type { SyncTables } from "#customer/provider.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";

import { defaultCard, dispatch, locate } from "./requests.ts";
import type { Payment, DispatchRoute, Links } from "./requests.ts";
import { observe, PaymentMismatch } from "./verification.ts";

export function purchaseProvider(db: JazzDb, tables: Tables, client: Stripe) {
  const mappings = (tx: JazzTransaction, id: string) => readMappings(tx, tables, id);

  // @lat: [[stripe#Payment route selection]]
  const selectRoute = Effect.fnUntraced(function* (
    customer: SynzaCustomer,
    forceCheckout: boolean,
    destinations: Option.Option<{ readonly successUrl: string; readonly cancelUrl: string }>,
  ) {
    const stripeCustomerId = yield* ensureCustomerLink(db, tables, client, customer);
    if (!forceCheckout) {
      const card = yield* defaultCard(client, stripeCustomerId);
      if (Option.isSome(card))
        return Option.some(
          preparePayment({ route: "direct", stripeCustomerId, cardId: card.value }),
        );
    }
    return Option.map(destinations, (urls) =>
      preparePayment({ route: "checkout", stripeCustomerId, ...urls }),
    );
  });

  // @lat: [[purchase#Buy a Plan]]
  const preparePayment = (route: DispatchRoute) =>
    Effect.fnUntraced(function* (tx: JazzTransaction, terms: PurchaseTerms) {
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
      // Only the creator receives this effect, and only after preparation commits.
      return { send: sendPayment(payment) };
    });

  const sendPayment = Effect.fnUntraced(function* (payment: Payment & DispatchRoute) {
    const links = yield* dispatch(client, payment);
    yield* billingTransaction(db, (tx) => reconcile(tx, { ...payment, ...links }, "record")).pipe(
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
  });

  // @lat: [[stripe#Verification by operation#Purchase payments]]
  const verify = Effect.fnUntraced(function* (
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
        const purchase = yield* Effect.fromOption(row, () =>
          mismatch(purchaseId, "purchase record"),
        );
        const terms = yield* purchaseTerms(tx, tables, purchase);
        const current = yield* binding(tx, purchaseId);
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
      reconcile: (tx: JazzTransaction, mode: Reconciliation) => reconcile(tx, evidence, mode),
    };
  });

  const event = Effect.fnUntraced(function* (
    kind: "payment_intent" | "checkout.session",
    id: string,
  ) {
    const source = yield* locate(client, kind, id);
    return yield* verify(source);
  });

  // @lat: [[stripe#Operation identity and correlation]]
  const reconcile = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    payment: (Payment & Links) | StripeEvidence,
    mode: Reconciliation,
  ) {
    const { purchaseId, customerId } = payment.terms;
    const current = yield* binding(tx, purchaseId);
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

  const binding = Effect.fnUntraced(function* (tx: JazzTransaction, purchaseId: string) {
    const rows = yield* tx.all(tables.synza_stripe_purchase.where({ purchaseId }));
    if (rows.length !== 1) return yield* mismatch(purchaseId, "Stripe binding", rows.length);
    return rows[0];
  });

  return { mappings, selectRoute, verify, event };
}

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

type Tables = Pick<
  typeof app,
  "synza_purchase" | "synza_plan_version" | "synza_stripe_plan" | "synza_stripe_purchase"
> &
  SyncTables;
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
    readonly state: PaymentState;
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
