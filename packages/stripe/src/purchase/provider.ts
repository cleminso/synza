/* Connect Synza purchases to Stripe payments. */
import { Data, Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { acceptPayment, billingTransaction, PaymentRequired, purchaseTerms } from "synza/provider";
import type { PaymentRoute, PurchaseProvider, PurchaseTerms } from "synza/provider";

import { readMappings } from "#catalog/provider.ts";
import { customerMapping } from "#customer/provider.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { RouteFailure } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import type { InvalidStripeResponse } from "#setup/read.ts";
import { processWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import {
  createIntent,
  createSession,
  discoverPayment,
  invoiceGeneratedIntent,
  paymentSource,
} from "./requests.ts";
import type { Payment, Links, Resources } from "./requests.ts";
import { observe, PaymentMismatch } from "./verification.ts";

type Tables = StripeContext["tables"];

type Failure =
  | RouteFailure
  | InvalidPaymentTotal
  | Effect.Error<ReturnType<typeof executePayment | typeof loadPayment | typeof recordPayment>>;

export function purchaseProvider(
  ctx: StripeContext,
): PurchaseProvider<StripeAuthenticationAction, Failure> {
  return {
    selectRoute: (tx, owner, interaction, urls, previous, amount) =>
      amount < 50n || amount > 99_999_999n
        ? Effect.fail(new InvalidPaymentTotal({ amount }))
        : paymentRoute(tx, ctx, owner, interaction, urls, previous),
    // @lat: [[stripe#Verification by operation#Purchase payments]]
    bind: Effect.fnUntraced(function* (tx, terms, priceId, selected) {
      const { purchaseId } = terms;
      yield* tx.insert(ctx.tables.synza_stripe_purchase, {
        purchaseId,
        paymentRoute: selected.route,
      });
      const payment = executePayment(ctx, { terms, ...selected, priceId }).pipe(
        Effect.catchTag("InvalidStripeResponse", invalidEvidence(purchaseId)),
      );
      return { payment };
    }),
    resume: Effect.fnUntraced(function* (tx, terms) {
      const current = yield* loadPayment(tx, ctx.tables, terms);
      const payment = paymentEvidence(ctx.tables, ctx.stripe, current).pipe(
        Effect.catchTag("InvalidStripeResponse", invalidEvidence(terms.purchaseId)),
      );
      return { payment };
    }),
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
    read: verifyPayment(ctx, kind, resourceId, event.data.object),
    accept: (tx, evidence) =>
      evidence
        ? acceptPayment(tx, ctx.tables, evidence)
        : excludeInvoiceIntent(tx, ctx.tables, resourceId),
  }).pipe(Effect.asVoid);

// A Purchase can acquire the reference during provider discovery.
const excludeInvoiceIntent = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  intentId: string,
) {
  const purchase = yield* tx.one(
    tables.synza_stripe_purchase.where({ stripePaymentIntentId: intentId }).select("purchaseId"),
  );
  if (Option.isSome(purchase))
    return yield* mismatch(purchase.value.purchaseId, "Invoice PaymentIntent");
  return false;
});

// @lat: [[purchase#Purchase results]]
// After dispatch, malformed evidence cannot establish the payment outcome.
const invalidEvidence = (purchaseId: string) => (cause: InvalidStripeResponse) =>
  new PaymentMismatch({ source: "stripe", purchaseId, field: cause.field, cause });

const executePayment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  payment: { terms: PurchaseTerms; priceId: string } & PaymentRoute,
) {
  if (payment.route === "unavailable")
    return yield* new PaymentRequired({ purchaseId: payment.terms.purchaseId });
  const created =
    payment.route === "direct"
      ? yield* createIntent(ctx.stripe, payment)
      : yield* createSession(ctx.stripe, payment);
  const { links } = created;
  const linked = { ...payment, ...links };
  if ("invalidIntent" in created && created.invalidIntent) {
    // The Session is the only usable continuation when its Intent reference is malformed.
    yield* billingTransaction(ctx.db, (tx) => recordPayment(tx, ctx.tables, linked));
    return yield* created.invalidIntent;
  }
  return yield* paymentEvidence(ctx.tables, ctx.stripe, linked, links, created.resources);
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
const verifyPayment = Effect.fnUntraced(function* (
  { db, tables, stripe: client }: StripeContext,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
  input: unknown,
) {
  const source = yield* paymentSource(client, kind, resourceId, input);
  const load = (candidate: { purchaseId: Option.Option<string>; links: Links }) =>
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const purchaseId = yield* attribution(tx, tables, candidate.purchaseId, candidate.links);
        const row = yield* tx.one(tables.synza_purchase.where({ id: purchaseId }));
        const purchase = yield* Effect.fromOption(row, () =>
          mismatch(purchaseId, "purchase record"),
        );
        const terms = yield* purchaseTerms(tx, tables, purchase);
        return yield* loadPayment(tx, tables, terms);
      }),
    );
  const retained = yield* load(source).pipe(
    Effect.catchTag("PaymentReferenceConflict", (error) =>
      error.reason === "Missing" ? Effect.undefined : Effect.fail(error),
    ),
  );
  const intent = source.resources.intent;
  if (
    intent?.status === "canceled" &&
    (intent.cancellation_reason === "void_invoice" ||
      intent.cancellation_reason === "failed_invoice")
  ) {
    if (retained) return yield* mismatch(retained.terms.purchaseId, "Invoice cancellation");
    return undefined;
  }
  const { links, resources, purchaseId } = retained
    ? source
    : yield* discoverPayment(client, source);
  if (!retained && intent && Option.isNone(links.sessionId)) {
    if (yield* invoiceGeneratedIntent(client, intent)) return undefined;
    return yield* new PaymentReferenceConflict({ reason: "Missing", links, purchaseId });
  }
  const payment = retained ?? (yield* load({ links, purchaseId }));
  if (Option.isSome(links.sessionId) && payment.route !== "checkout")
    return yield* mismatch(payment.terms.purchaseId, "paymentRoute");
  return yield* paymentEvidence(tables, client, payment, links, resources);
});

const loadPayment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
) {
  const { purchaseId } = terms;
  const current = yield* binding(tx, tables, purchaseId);
  const association = yield* customerMapping(tx, tables, terms.customerId);
  if (Option.isNone(association))
    return yield* new PurchaseCustomerMappingConflict({
      customerId: terms.customerId,
      reason: "Missing",
    });
  const route = current.paymentRoute;
  if (route === "unavailable") return yield* new PaymentRequired({ purchaseId });
  const payment = {
    terms,
    customerRef: association.value.providerId,
    sessionId: Option.fromNullishOr(current.stripeCheckoutSessionId),
    intentId: Option.fromNullishOr(current.stripePaymentIntentId),
  };
  if (route === "direct") return { ...payment, route } as const;
  const priceId = yield* priceFor(tx, tables, terms.planVersionId);
  return { ...payment, route, priceId } as const;
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
const paymentEvidence = Effect.fnUntraced(function* (
  tables: Tables,
  client: StripeContext["stripe"],
  payment: Payment & Links,
  links: Links = payment,
  resources?: Resources,
) {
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
    record: (tx: JazzTransaction, accepted: boolean) =>
      recordPayment(tx, tables, evidence, accepted && observation.state.status !== "settled"),
  };
});

// @lat: [[stripe#Operation identity and correlation]]
const recordPayment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  payment: Payment & Links,
  stale = false,
) {
  const { purchaseId } = payment.terms;
  const current = yield* binding(tx, tables, purchaseId);
  const sessionId = Option.getOrNull(payment.sessionId);
  // A webhook can bind the Intent before the Session creation response arrives.
  const intentId = Option.getOrElse(payment.intentId, () => current.stripePaymentIntentId);
  if (current.paymentRoute !== payment.route) return yield* mismatch(purchaseId, "paymentRoute");
  if (current.stripeCheckoutSessionId && current.stripeCheckoutSessionId !== sessionId)
    return yield* mismatch(purchaseId, "stripeCheckoutSessionId");
  if (current.stripePaymentIntentId && current.stripePaymentIntentId !== intentId)
    return yield* mismatch(purchaseId, "stripePaymentIntentId");
  yield* attribution(tx, tables, Option.some(purchaseId), {
    sessionId: payment.sessionId,
    intentId: Option.fromNullishOr(intentId),
  });
  if (stale) return;
  if (current.stripeCheckoutSessionId === sessionId && current.stripePaymentIntentId === intentId)
    return;
  yield* tx.update(tables.synza_stripe_purchase, current.id, {
    stripeCheckoutSessionId: sessionId,
    stripePaymentIntentId: intentId,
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
  const prices = yield* readMappings(tx, tables, planVersionId);
  if (prices.length !== 1 || prices[0].interval !== "once")
    return yield* new InvalidPurchasePrice({ planVersionId, count: prices.length });
  return prices[0].priceId;
});

class PaymentReferenceConflict extends Data.TaggedError("PaymentReferenceConflict")<{
  reason: "Missing" | "Invalid" | "Conflicting";
  links: Links;
  purchaseId: Option.Option<string>;
}> {}
class InvalidPaymentTotal extends Data.TaggedError("InvalidPaymentTotal")<{ amount: bigint }> {}
class InvalidPurchasePrice extends Data.TaggedError("InvalidPurchasePrice")<{
  planVersionId: string;
  count: number;
}> {}
class PurchaseCustomerMappingConflict extends Data.TaggedError("PurchaseCustomerMappingConflict")<{
  customerId: string;
  reason: "Missing";
}> {}
const validId = Schema.is(Schema.String.check(Schema.isUUID()));

const mismatch = (purchaseId: string, field: string, count?: number) =>
  new PaymentMismatch({ source: "binding", purchaseId, field, count });
