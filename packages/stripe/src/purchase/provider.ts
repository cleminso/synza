/* Select, execute and reconcile Stripe payments for Core Purchase reservations. */
import { Data, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import {
  acceptPayment,
  billingTransaction,
  purchaseTerms,
  readPurchaseReservation,
} from "synza/provider";
import type {
  Notify,
  PaymentRoute,
  PurchaseProvider,
  PurchaseTerms,
  StripeAuthenticationAction,
} from "synza/provider";

import { readPriceMappings } from "#catalog/mappings.ts";
import { uniqueMapping } from "#customer/provider.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { RouteFailure } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import { withPrimaryFailure } from "#setup/error.ts";
import { processWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import { discoverPaymentOrigin, resolvePaymentResource } from "./discovery.ts";
import { createPayment } from "./requests.ts";
import {
  conflict,
  verifyPayment,
  signedPurchaseReference,
  resolveEventEvidence,
  mismatch,
  PaymentReferenceConflict,
} from "./verification.ts";
import type {
  PaymentClaim,
  PaymentReferences,
  PaymentSource,
  StripePayment,
} from "./verification.ts";

export function purchaseProvider(
  ctx: StripeContext,
): PurchaseProvider<StripeAuthenticationAction, PurchaseFailure> {
  return {
    eligibleRoute: (tx, { customer, totalAmountCents, interaction, destinations }) =>
      totalAmountCents < 50n || totalAmountCents > 99_999_999n
        ? Effect.fail(new InvalidPaymentTotal({ totalAmountCents }))
        : paymentRoute(tx, ctx, customer, interaction, destinations),
    pay: (terms, route, stripePriceId) => collectPayment(ctx, terms, route, stripePriceId),
    inspect: (tx, terms) =>
      Effect.map(readPurchasePayment(tx, ctx.tables, terms), (payment) =>
        verifyCommandPayment(ctx, payment),
      ),
  };
}

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const purchaseEvent = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
  notify: Notify,
) {
  const result = yield* processWebhook(ctx.db, ctx.tables, event, resourceId, {
    read: verifyEvent(ctx, kind, resourceId, event.data.object),
    accept: (tx, payment) =>
      payment
        ? acceptPayment(tx, ctx.tables, payment.evidence, payment.customerId)
        : assertNoPurchaseOwner(tx, ctx.tables, resourceId),
  });
  // @lat: [[webhook#When handlers run]]
  const purchase = Option.getOrUndefined(result);
  if (purchase) yield* notify({ purchase });
});

// @lat: [[purchase#Handle uncertain payment]]
const collectPayment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  terms: PurchaseTerms,
  route: Exclude<PaymentRoute, { route: "unavailable" }>,
  stripePriceId: string,
) {
  const source = yield* createPayment(ctx.stripe, terms, route, stripePriceId);
  const payment = { terms, stripeCustomerId: route.providerCustomerId, stripePriceId };
  return yield* verifyCommandPayment(ctx, payment, source);
});

// @lat: [[purchase#Handle uncertain payment]]
function retainPayment(
  { db, tables }: StripeContext,
  terms: PurchaseTerms,
  links: PaymentReferences,
) {
  const { purchaseId, synzaCustomerId, route } = terms;
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* readPurchaseReservation(tx, tables, purchaseId);
      if (
        Option.isNone(row) ||
        row.value.synzaCustomerId !== synzaCustomerId ||
        row.value.route !== route
      )
        return yield* conflict(links, purchaseId);
      yield* recordPaymentReferences(
        tx,
        tables,
        purchaseId,
        links,
        row.value.acceptedAt !== null ? "preserve" : "recover",
      );
    }),
  );
}

// @lat: [[purchase#Purchase results]]
function verifyCommandPayment(ctx: StripeContext, payment: StripePayment, created?: PaymentSource) {
  return Effect.gen(function* () {
    const source = created ?? (yield* resolvePaymentResource(ctx.stripe, payment));
    return yield* paymentEvidence(ctx, payment, source, created ? "create" : "continue");
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "InvalidStripeResponse" ? mismatch(payment, error.field, error) : error,
    ),
  );
}

const verifyEvent = Effect.fnUntraced(function* (
  ctx: StripeContext,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
  input: unknown,
) {
  const claim = signedPurchaseReference(kind, resourceId, input);
  const retained = claim ? yield* readEventPayment(ctx, claim) : undefined;
  const source = yield* resolveEventEvidence(ctx.stripe, kind, resourceId, input);
  const payment = retained ?? (yield* readEventPayment(ctx, source));
  if (payment) {
    const resource = yield* resolvePaymentResource(ctx.stripe, payment, source);
    const evidence = yield* paymentEvidence(ctx, payment, resource);
    return { evidence, customerId: payment.customerId };
  }
  const resource = yield* discoverPaymentOrigin(ctx.stripe, source);
  if (!resource) return;
  const original = yield* readEventPayment(ctx, resource);
  if (!original)
    return yield* new PaymentReferenceConflict({
      reason: "Missing",
      links: { intentId: resource.intentId, sessionId: resource.sessionId },
    });
  const evidence = yield* paymentEvidence(ctx, original, resource);
  return { evidence, customerId: original.customerId };
});

function readEventPayment({ db, tables }: StripeContext, claim: PaymentClaim) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const purchaseId = yield* resolvePurchaseId(tx, tables, claim, claim.purchaseId);
      if (!purchaseId) return;
      const row = yield* readPurchaseReservation(tx, tables, purchaseId);
      if (Option.isNone(row) || (row.value.route === "direct" && claim.sessionId))
        return yield* conflict(claim, purchaseId);
      const terms = yield* purchaseTerms(tx, tables, row.value);
      return yield* readPurchasePayment(tx, tables, terms, claim);
    }),
  );
}

// An Intent may have acquired a Purchase binding during Invoice discovery.
const assertNoPurchaseOwner = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  intentId: string,
) {
  const purchaseId = yield* resolvePurchaseId(tx, tables, { intentId });
  if (purchaseId) return yield* conflict({ intentId }, purchaseId);
  return undefined;
});

const readPurchasePayment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
  incoming?: PaymentReferences,
) {
  const { synzaCustomerId } = terms;
  const stored = yield* readBinding(tx, tables, terms.purchaseId, incoming);
  const mappings = yield* tx.all(
    tables.synza_stripe_customer
      .where({ synzaCustomerId })
      .select("id", "stripeCustomerId")
      .include({ customer: tables.synza_customer.select("customerId") })
      .limit(2),
  );
  const mapping = yield* uniqueMapping(mappings, synzaCustomerId);
  if (!mapping?.customer) return yield* new PurchaseCustomerMappingConflict({ synzaCustomerId });
  const payment = {
    terms,
    stripeCustomerId: mapping.stripeCustomerId,
    customerId: mapping.customer.customerId,
    sessionId: stored?.sessionId,
    intentId: stored?.intentId,
  };
  if (terms.route !== "hosted") return payment;
  const prices = yield* readPriceMappings(tx, tables, terms.planVersionId);
  if (prices.length !== 1 || prices[0].interval !== "once")
    return yield* new InvalidPurchasePrice({ planVersionId: terms.planVersionId });
  return { ...payment, stripePriceId: prices[0].providerPriceId };
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
const paymentEvidence = Effect.fnUntraced(function* (
  ctx: StripeContext,
  payment: StripePayment,
  source: PaymentSource,
  origin: "create" | "continue" | "delivery" = "delivery",
) {
  const observation = yield* verifyPayment(ctx.stripe, payment, source, origin === "continue");
  const { terms } = payment;
  if (observation.state._tag === "Failure") {
    const { failure } = observation.state;
    if (origin !== "delivery" && !(observation.sessionId ? payment.sessionId : payment.intentId))
      yield* withPrimaryFailure(failure, retainPayment(ctx, terms, observation));
    return yield* failure;
  }
  const state = observation.state.success;
  return {
    terms,
    state,
    record: (tx: JazzTransaction, accepted: boolean) =>
      recordPaymentReferences(
        tx,
        ctx.tables,
        terms.purchaseId,
        observation,
        accepted && state.status !== "settled" ? "preserve" : "accept",
      ),
  };
});

// @lat: [[purchase#Accept payment]]
const recordPaymentReferences = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  purchaseId: string,
  links: PaymentReferences,
  mode: "preserve" | "recover" | "accept",
) {
  const current = yield* readBinding(tx, tables, purchaseId, links);
  const sessionId = current?.sessionId ?? links.sessionId;
  const intentId = current?.intentId ?? links.intentId;
  if (!sessionId && !intentId) return yield* conflict(links, purchaseId);
  yield* resolvePurchaseId(tx, tables, { sessionId, intentId }, purchaseId);
  if (mode === "preserve") return;
  // A linked Intent can exclude the Session without becoming a retained payment.
  const retainedIntent = mode === "recover" && links.sessionId ? current?.intentId : intentId;
  const values = {
    stripeCheckoutSessionId: sessionId ?? null,
    stripePaymentIntentId: retainedIntent ?? null,
  };
  if (!current) {
    yield* tx.insert(tables.synza_stripe_purchase, { purchaseId, ...values });
  } else if (current.sessionId !== sessionId || current.intentId !== retainedIntent) {
    yield* tx.update(tables.synza_stripe_purchase, current.id, values);
  }
});

// Empty predicates protect competing first inserts, including different Purchases claiming one payment.
const readBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  purchaseId: string,
  incoming: PaymentReferences = {},
) {
  const rows = yield* tx.all(tables.synza_stripe_purchase.where({ purchaseId }).limit(2));
  const row = rows[0];
  if (!row) return;
  const sessionId = row.stripeCheckoutSessionId ?? undefined;
  const intentId = row.stripePaymentIntentId ?? undefined;
  if (
    rows.length > 1 ||
    (sessionId && incoming.sessionId && sessionId !== incoming.sessionId) ||
    (intentId && incoming.intentId && intentId !== incoming.intentId)
  )
    return yield* conflict(incoming, purchaseId);
  return { id: row.id, sessionId, intentId };
});

// @lat: [[stripe#Operation identity and correlation]]
const resolvePurchaseId = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  links: PaymentReferences,
  claim?: string,
) {
  const table = tables.synza_stripe_purchase;
  const sessions = links.sessionId
    ? yield* tx.all(table.where({ stripeCheckoutSessionId: links.sessionId }).limit(2))
    : [];
  const intents = links.intentId
    ? yield* tx.all(table.where({ stripePaymentIntentId: links.intentId }).limit(2))
    : [];
  const purchaseId = claim ?? sessions[0]?.purchaseId ?? intents[0]?.purchaseId;
  if (
    sessions.length > 1 ||
    intents.length > 1 ||
    (sessions[0] && sessions[0].purchaseId !== purchaseId) ||
    (intents[0] && intents[0].purchaseId !== purchaseId)
  )
    return yield* conflict(links);
  return purchaseId;
});

type Tables = StripeContext["tables"];
type PurchaseFailure =
  | RouteFailure
  | InvalidPaymentTotal
  | Effect.Error<
      ReturnType<
        typeof collectPayment | typeof readPurchasePayment | typeof recordPaymentReferences
      >
    >;

class InvalidPaymentTotal extends Data.TaggedError("InvalidPaymentTotal")<{
  totalAmountCents: bigint;
}> {}
class PurchaseCustomerMappingConflict extends Data.TaggedError("PurchaseCustomerMappingConflict")<{
  synzaCustomerId: string;
}> {}
class InvalidPurchasePrice extends Data.TaggedError("InvalidPurchasePrice")<{
  planVersionId: string;
}> {}
