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
  PaymentRoute,
  PurchaseProvider,
  PurchaseTerms,
  StripeAuthenticationAction,
} from "synza/provider";

import { readPriceMappings } from "#catalog/mappings.ts";
import { customerMapping } from "#customer/provider.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { RouteFailure } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import { processWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import { discoverPaymentOrigin, resolvePaymentResource } from "./discovery.ts";
import { createPayment } from "./requests.ts";
import {
  conflict,
  verifyPayment,
  signedPurchaseReference,
  resolveEventEvidence,
  PaymentMismatch,
  PaymentReferenceConflict,
} from "./verification.ts";
import type { PaymentReferences, PaymentSource, StripePayment } from "./verification.ts";

export function purchaseProvider(
  ctx: StripeContext,
): PurchaseProvider<StripeAuthenticationAction, PurchaseFailure> {
  return {
    eligibleRoute: (tx, { customer, amount: amountCents, interaction, destinations }) =>
      amountCents < 50n || amountCents > 99_999_999n
        ? Effect.fail(new InvalidPaymentTotal({ amount: amountCents }))
        : paymentRoute(tx, ctx, customer, interaction, destinations),
    pay: (terms, route, priceId) => collectPayment(ctx, terms, route, priceId),
    inspect: (tx, terms) =>
      Effect.map(readPurchasePayment(tx, ctx.tables, terms), (payment) =>
        verifyCommandPayment(ctx, payment),
      ),
  };
}

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const purchaseEvent = (
  ctx: StripeContext,
  event: Delivery,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
) =>
  processWebhook(ctx.db, ctx.tables, event, resourceId, {
    read: verifyEvent(ctx, kind, resourceId, event.data.object),
    accept: (tx, payment) =>
      payment
        ? acceptPayment(tx, ctx.tables, payment)
        : assertNoPurchaseOwner(tx, ctx.tables, resourceId),
  }).pipe(Effect.asVoid);

// @lat: [[purchase#Handle uncertain payment]]
const collectPayment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  terms: PurchaseTerms,
  route: Exclude<PaymentRoute, { route: "unavailable" }>,
  priceId: string,
) {
  const source = yield* createPayment(ctx.stripe, terms, route, priceId);
  const payment = { terms, customerRef: route.customerRef, priceId };
  return yield* verifyCommandPayment(ctx, payment, source).pipe(
    Effect.tapError((error) => {
      // A malformed Intent link does not invalidate the returned Session ID.
      if (!source.session || error._tag !== "PaymentMismatch" || error.field !== "payment_intent")
        return Effect.void;
      return retainSession(ctx, terms, source.session.id);
    }),
  );
});

function retainSession({ db, tables }: StripeContext, terms: PurchaseTerms, sessionId: string) {
  const { purchaseId, customerId } = terms;
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* readPurchaseReservation(tx, tables, purchaseId);
      if (Option.isNone(row) || row.value.customerId !== customerId || row.value.route !== "hosted")
        return yield* conflict({}, purchaseId);
      yield* recordPaymentReferences(
        tx,
        tables,
        purchaseId,
        { sessionId },
        row.value.acceptedAt !== null,
      );
    }),
  );
}

// @lat: [[purchase#Purchase results]]
function verifyCommandPayment(ctx: StripeContext, payment: StripePayment, created?: PaymentSource) {
  return Effect.gen(function* () {
    const source = created ?? (yield* resolvePaymentResource(ctx.stripe, payment));
    return yield* paymentEvidence(ctx, payment, source);
  }).pipe(
    Effect.catchTag("InvalidStripeResponse", (cause) =>
      Effect.fail(
        new PaymentMismatch({
          purchaseId: payment.terms.purchaseId,
          field: cause.field,
          cause,
        }),
      ),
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
    return yield* paymentEvidence(ctx, payment, resource);
  }
  const resource = yield* discoverPaymentOrigin(ctx.stripe, source);
  if (!resource) return;
  const original = yield* readEventPayment(ctx, resource);
  if (!original)
    return yield* new PaymentReferenceConflict({
      reason: "Missing",
      links: { intentId: resource.intentId, sessionId: resource.sessionId },
    });
  return yield* paymentEvidence(ctx, original, resource);
});

function readEventPayment({ db, tables }: StripeContext, source: PaymentSource) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const purchaseId = yield* resolvePurchaseId(tx, tables, source, source.purchaseId);
      if (!purchaseId) return;
      const row = yield* readPurchaseReservation(tx, tables, purchaseId);
      if (Option.isNone(row) || (row.value.route === "direct" && source.sessionId))
        return yield* conflict(source, purchaseId);
      const terms = yield* purchaseTerms(tx, tables, row.value);
      return yield* readPurchasePayment(tx, tables, terms, source);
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
  return false;
});

const readPurchasePayment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
  incoming?: PaymentReferences,
) {
  const stored = yield* readBinding(tx, tables, terms.purchaseId, incoming);
  const mapping = yield* customerMapping(tx, tables, terms.customerId);
  if (Option.isNone(mapping))
    return yield* new PurchaseCustomerMappingConflict({ customerId: terms.customerId });
  const payment = {
    terms,
    customerRef: mapping.value.providerId,
    sessionId: stored?.stripeCheckoutSessionId ?? undefined,
    intentId: stored?.stripePaymentIntentId ?? undefined,
  };
  if (terms.route !== "hosted") return payment;
  const prices = yield* readPriceMappings(tx, tables, terms.planVersionId);
  if (prices.length !== 1 || prices[0].interval !== "once")
    return yield* new InvalidPurchasePrice({ planVersionId: terms.planVersionId });
  return { ...payment, priceId: prices[0].priceId };
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
const paymentEvidence = Effect.fnUntraced(function* (
  { stripe, tables }: StripeContext,
  payment: StripePayment,
  source: PaymentSource,
) {
  const observation = yield* verifyPayment(stripe, payment, source);
  const { terms } = payment;
  return {
    terms,
    state: observation.state,
    record: (tx: JazzTransaction, accepted: boolean) =>
      recordPaymentReferences(
        tx,
        tables,
        terms.purchaseId,
        observation,
        accepted && observation.state.status !== "settled",
      ),
  };
});

// @lat: [[purchase#Accept payment]]
const recordPaymentReferences = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  purchaseId: string,
  links: PaymentReferences,
  preserveReferences: boolean,
) {
  const current = yield* readBinding(tx, tables, purchaseId, links);
  const { sessionId, intentId } = links;
  const stripeCheckoutSessionId = current?.stripeCheckoutSessionId ?? sessionId ?? null;
  const stripePaymentIntentId = current?.stripePaymentIntentId ?? intentId ?? null;
  if (!stripeCheckoutSessionId && !stripePaymentIntentId) return yield* conflict(links, purchaseId);
  yield* resolvePurchaseId(
    tx,
    tables,
    {
      sessionId: stripeCheckoutSessionId ?? undefined,
      intentId: stripePaymentIntentId ?? undefined,
    },
    purchaseId,
  );
  if (preserveReferences) return;
  if (!current) {
    yield* tx.insert(tables.synza_stripe_purchase, {
      purchaseId,
      stripeCheckoutSessionId,
      stripePaymentIntentId,
    });
  } else if (
    current.stripeCheckoutSessionId !== stripeCheckoutSessionId ||
    current.stripePaymentIntentId !== stripePaymentIntentId
  ) {
    yield* tx.update(tables.synza_stripe_purchase, current.id, {
      stripeCheckoutSessionId,
      stripePaymentIntentId,
    });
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
  const current = rows[0];
  const { sessionId, intentId } = incoming;
  if (
    rows.length > 1 ||
    (current?.stripeCheckoutSessionId &&
      sessionId &&
      current.stripeCheckoutSessionId !== sessionId) ||
    (current?.stripePaymentIntentId && intentId && current.stripePaymentIntentId !== intentId)
  )
    return yield* conflict(incoming, purchaseId);
  return current;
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

class InvalidPaymentTotal extends Data.TaggedError("InvalidPaymentTotal")<{ amount: bigint }> {}
class PurchaseCustomerMappingConflict extends Data.TaggedError("PurchaseCustomerMappingConflict")<{
  customerId: string;
}> {}
class InvalidPurchasePrice extends Data.TaggedError("InvalidPurchasePrice")<{
  planVersionId: string;
}> {}
