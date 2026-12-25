/* Verify Stripe payment evidence against the original Purchase and its retained links. */
import { Data, Effect, Predicate, Result, Schema } from "effect";
import type Stripe from "stripe";

import type { PaymentState, PurchaseTerms, StripeAuthenticationAction } from "synza/provider";

import { authenticationAction } from "#payment-method/authentication.ts";
import { invalidResponse, paymentUrl, referenceId, validId } from "#setup/read.ts";

import { retrieveIntent, retrieveSession, retrieveItems } from "./requests.ts";

// @lat: [[stripe#Verification by operation#Purchase payments]]
// Contradictions fail verification. An unavailable outcome does not erase ownership.
export const verifyPayment = Effect.fnUntraced(function* (
  client: Stripe,
  payment: StripePayment,
  source: PaymentSource,
  continuing: boolean,
) {
  const { purchaseId, route } = payment.terms;
  const intentId = source.intentId ?? source.intent?.id ?? payment.intentId;
  const sessionId = source.sessionId ?? source.session?.id ?? payment.sessionId;
  const links = { intentId, sessionId };
  if (
    (payment.intentId !== undefined && payment.intentId !== intentId) ||
    (payment.sessionId !== undefined && payment.sessionId !== sessionId) ||
    (source.purchaseId !== undefined && source.purchaseId !== purchaseId) ||
    (intentId !== undefined && !validId(intentId)) ||
    (sessionId !== undefined && !validId(sessionId)) ||
    route === "unavailable"
  )
    return yield* conflict(links, purchaseId);

  if (!validId(payment.stripeCustomerId)) return yield* mismatch(payment, "customer");
  if (route === "direct") {
    if (sessionId) return yield* conflict(links, purchaseId);
    const { intent } = source;
    if (!isIntentPayment(intent) || !validId(intent.id) || intent.id !== intentId)
      return yield* mismatch(payment, "PaymentIntent");
    const state = yield* verifyIntent(payment, intent);
    return { intentId: intent.id, state };
  }
  const { session } = source;
  if (!session || !isSession(session) || !validId(session.id) || session.id !== sessionId)
    return yield* mismatch(payment, "Checkout Session");
  const linked = referenceId(session.payment_intent);
  if ((intentId && intentId !== linked) || (source.intent && source.intent.id !== intentId))
    return yield* conflict(links, purchaseId);
  const intent = yield* verifySessionOwner(payment, source, linked);
  const state = yield* sessionOutcome(client, payment, session, intent, continuing);
  return { sessionId: session.id, intentId: validId(linked) ? linked : undefined, state };
});

// @lat: [[stripe#Operation identity and correlation]]
export const resolveEventEvidence = Effect.fnUntraced(function* (
  client: Stripe,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
  input: unknown,
) {
  if (
    !validId(resourceId) ||
    !Predicate.isObject(input) ||
    input.object !== kind ||
    input.id !== resourceId
  )
    return yield* invalidResponse(resourceId, "identity");
  return yield* kind === "payment_intent"
    ? resolveIntentEvidence(client, resourceId, input)
    : resolveSessionEvidence(client, resourceId, input);
});

const required = Result.succeed({ status: "payment_required" } as const);
const settled = Result.succeed({ status: "settled" } as const);
const pending = Result.succeed({ status: "pending" } as const);

const verifyIntent = Effect.fnUntraced(function* (payment: StripePayment, intent: Intent) {
  const { purchaseId, currency, totalAmountCents, interaction } = payment.terms;
  const reference = intent.metadata?.synza_purchase_id;
  if (reference !== purchaseId && !(reference === undefined && payment.intentId === intent.id))
    return yield* mismatch(payment, "PaymentIntent purchase reference");
  if (isInvoiceCancellation(intent)) return yield* conflict({ intentId: intent.id }, purchaseId);
  if (referenceId(intent.customer) !== payment.stripeCustomerId)
    return yield* mismatch(payment, "customer");
  if (intent.currency !== currency) return yield* mismatch(payment, "currency");
  if (BigInt(intent.amount) !== totalAmountCents) return yield* mismatch(payment, "amount");
  if (intent.status === "succeeded" && BigInt(intent.amount_received) !== totalAmountCents)
    return yield* mismatch(payment, "amount_received");
  if (!hasValidAction(intent)) return Result.fail(mismatch(payment, "next_action"));
  switch (intent.status) {
    case "succeeded":
      return settled;
    case "processing":
    case "requires_capture":
      return pending;
    case "requires_action": {
      // @lat: [[stripe#Payment route selection]]
      if (interaction === "unattended") return required;
      const action = authenticationAction(intent);
      if (action === "invalidSecret") return Result.fail(mismatch(payment, "client_secret"));
      if (!action) return required;
      return Result.succeed({ status: "authentication", action } as const);
    }
    case "canceled":
    case "requires_payment_method":
    case "requires_confirmation":
      return required;
    default:
      return yield* mismatch(payment, "status");
  }
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
const verifySessionOwner = Effect.fnUntraced(function* (
  payment: StripePayment,
  source: Extract<PaymentSource, { session: Session }>,
  linked: string | undefined,
) {
  const { purchaseId, currency } = payment.terms;
  const { session, intent: incoming } = source;
  const reference = session.client_reference_id;
  if (session.mode !== "payment") return yield* mismatch(payment, "mode");
  if (referenceId(session.customer) !== payment.stripeCustomerId)
    return yield* mismatch(payment, "customer");
  if (session.currency !== currency) return yield* mismatch(payment, "currency");
  // An unreadable link supplies no ownership evidence. Never ignore expanded claims.
  const link = session.payment_intent;
  if (Predicate.isObject(link) && !compatibleIntent(session, link, purchaseId))
    return yield* invalidResponse(session.id, "payment_intent");
  const expanded = source.expanded ?? (validId(linked) && isIntent(link) ? link : undefined);
  const attributed =
    payment.sessionId === session.id ||
    (linked !== undefined && payment.intentId === linked) ||
    incoming?.metadata?.synza_purchase_id === purchaseId ||
    expanded?.metadata?.synza_purchase_id === purchaseId;
  if (reference !== purchaseId && !(reference == null && attributed))
    return yield* mismatch(payment, "Checkout Session purchase reference");
  if (incoming && !compatibleIntent(session, incoming))
    return yield* invalidResponse(session.id, "payment_intent");
  for (const claim of [
    incoming?.metadata?.synza_purchase_id,
    expanded?.metadata?.synza_purchase_id,
  ])
    if (claim !== undefined && claim !== purchaseId)
      return yield* conflict({ sessionId: session.id, intentId: linked }, purchaseId);
  return expanded ?? incoming;
});

// @lat: [[purchase#Purchase results]]
const sessionOutcome = Effect.fnUntraced(function* (
  client: Stripe,
  payment: StripePayment,
  session: Session,
  intent: Intent | undefined,
  continuing: boolean,
) {
  const link = session.payment_intent;
  if (session.line_items !== undefined && !(yield* verifyItems(session.line_items, payment)))
    return Result.fail(mismatch(payment, "line_items"));
  if (link != null && !validId(link) && (!isIntent(link) || !validId(link.id)))
    return Result.fail(invalidResponse(session.id, "payment_intent"));
  if (session.amount_total === null) return yield* mismatch(payment, "amount_total");
  if (session.status === "expired") return required;
  if (session.status === "complete" && session.payment_status === "unpaid") {
    // Only continuation needs to distinguish delayed failure from processing.
    if (continuing && validId(link)) {
      const read = yield* Effect.result(retrieveIntent(client, link));
      if (read._tag === "Failure") return Result.fail(read.failure);
      const current = read.success;
      if (
        Predicate.isObject(current) &&
        !compatibleIntent(session, current, payment.terms.purchaseId)
      )
        return yield* invalidResponse(session.id, "payment_intent");
      if (!isIntent(current) || !validId(current.id))
        return Result.fail(invalidResponse(session.id, "payment_intent"));
      intent = current;
    }
    return intent?.status === "requires_payment_method" || intent?.status === "canceled"
      ? required
      : pending;
  }
  let state: PaymentState<StripeAuthenticationAction>;
  if (isPaidSession(session)) {
    state = { status: "settled" };
  } else if (session.status === "open" && session.payment_status === "unpaid") {
    const url = paymentUrl(session.url);
    if (!url || typeof session.success_url !== "string" || typeof session.cancel_url !== "string")
      return required;
    state = {
      status: "checkout",
      url,
      destinations: { successUrl: session.success_url, cancelUrl: session.cancel_url },
    };
  } else return yield* mismatch(payment, "payment_status");
  if (session.line_items === undefined) {
    const read = yield* Effect.result(retrieveItems(client, session.id));
    if (read._tag === "Failure") return Result.fail(read.failure);
    if (!(yield* verifyItems(read.success, payment)))
      return Result.fail(mismatch(payment, "line_items"));
  }
  return Result.succeed(state);
});

const verifyItems = Effect.fnUntraced(function* (items: unknown, payment: StripePayment) {
  const {
    stripePriceId,
    terms: { currency, quantity },
  } = payment;
  if (!Predicate.isObject(items)) return false;
  if (items.has_more === true || (Array.isArray(items.data) && items.data.length !== 1))
    return yield* mismatch(payment, "line_items");
  if (!Array.isArray(items.data) || !Predicate.isObject(items.data[0])) return false;
  const item = items.data[0];
  const price = Predicate.isObject(item.price) ? item.price : undefined;
  if (
    !validId(stripePriceId) ||
    (price?.id !== undefined && price.id !== stripePriceId) ||
    (price?.currency !== undefined && price.currency !== currency) ||
    (item.currency !== undefined && item.currency !== currency) ||
    (item.quantity !== undefined &&
      (typeof item.quantity !== "number" ||
        !Number.isSafeInteger(item.quantity) ||
        BigInt(item.quantity) !== quantity))
  )
    return yield* mismatch(payment, "line_items");
  return isItems(items);
});

function isPaidSession(session: Session) {
  return (
    session.status === "complete" &&
    session.amount_total !== null &&
    (session.payment_status === "paid" ||
      (session.payment_status === "no_payment_required" && session.amount_total === 0))
  );
}

function compatibleIntent(session: Session, input: Record<string, unknown>, purchaseId?: string) {
  const { metadata, status, amount_received, cancellation_reason } = input;
  return (
    (input.object === undefined || input.object === "payment_intent") &&
    (!validId(input.id) || input.id === referenceId(session.payment_intent)) &&
    !contradictsTerms(input, session.customer, session.currency, session.amount_total) &&
    (purchaseId === undefined ||
      metadata == null ||
      (Predicate.isObject(metadata) &&
        (metadata.synza_purchase_id === undefined || metadata.synza_purchase_id === purchaseId))) &&
    !invoiceCancellationReason(cancellation_reason) &&
    (!isPaidSession(session) ||
      ((status === undefined || status === "succeeded") &&
        (amount_received === undefined || amount_received === session.amount_total)))
  );
}

function contradictsTerms(
  input: Record<string, unknown>,
  customer: unknown,
  currency: string | null,
  amount: number | null,
) {
  return (
    (input.customer !== undefined && referenceId(input.customer) !== referenceId(customer)) ||
    (input.currency !== undefined && input.currency !== currency) ||
    (input.amount !== undefined && input.amount !== amount)
  );
}

// A signed claim can rule out a payment before refresh. It cannot establish settlement.
export function signedPurchaseReference(
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
  input: unknown,
): PaymentClaim | undefined {
  if (
    !Predicate.isObject(input) ||
    input.object !== kind ||
    input.id !== resourceId ||
    !validId(resourceId)
  )
    return;
  if (kind === "payment_intent") {
    const purchaseId = Predicate.isObject(input.metadata)
      ? input.metadata.synza_purchase_id
      : undefined;
    if (isPurchaseId(purchaseId)) return { purchaseId, intentId: resourceId };
  } else if (isPurchaseId(input.client_reference_id)) {
    const intentId = referenceId(input.payment_intent);
    return {
      purchaseId: input.client_reference_id,
      sessionId: resourceId,
      intentId: validId(intentId) ? intentId : undefined,
    };
  }
}

const resolveIntentEvidence = Effect.fnUntraced(function* (
  client: Stripe,
  intentId: string,
  input: Record<string, unknown>,
) {
  let intent: Intent;
  if (isIntent(input) && (input.status === "succeeded" || input.status === "canceled")) {
    intent = input;
  } else {
    const retrieved = yield* retrieveIntent(client, intentId);
    if (!isIntent(retrieved)) return yield* invalidResponse(intentId, "PaymentIntent");
    intent = retrieved;
  }
  if (intent.id !== intentId || contradictsIntent(input, intent))
    return yield* invalidResponse(intentId, "PaymentIntent");
  const purchaseId = intent.metadata?.synza_purchase_id;
  if (purchaseId !== undefined && !isPurchaseId(purchaseId))
    return yield* new PaymentReferenceConflict({ reason: "Invalid", links: { intentId } });
  const source: PaymentSource = { intent, intentId, purchaseId };
  return source;
});

const resolveSessionEvidence = Effect.fnUntraced(function* (
  client: Stripe,
  resourceId: string,
  input: Record<string, unknown>,
) {
  let session: Session;
  if (isSession(input) && isPaidSession(input)) {
    session = input;
  } else {
    const retrieved = yield* retrieveSession(client, resourceId);
    if (!isSession(retrieved)) return yield* invalidResponse(resourceId, "Checkout Session");
    session = retrieved;
  }
  if (session.id !== resourceId || session.mode !== "payment" || contradictsSession(input, session))
    return yield* invalidResponse(resourceId, "Checkout Session");
  if (session === input) {
    const source: PaymentSource = yield* sessionEvidence(session);
    return source;
  }
  const evidence = { ...session, line_items: input.line_items ?? session.line_items };
  const signed = input.payment_intent;
  const source = yield* sessionEvidence(evidence);
  if (!Predicate.isObject(signed)) return source;
  if (!isIntent(signed)) return yield* invalidResponse(resourceId, "payment_intent");
  // Only unfinished Intents can advance to settlement after the signed observation.
  const original =
    input.payment_status === "unpaid" && unfinished(signed.status)
      ? { ...session, payment_status: "unpaid" }
      : session;
  if (
    !compatibleIntent(original, signed) ||
    (source.expanded && contradictsIntent(signed, source.expanded))
  )
    return yield* invalidResponse(resourceId, "payment_intent");
  const claim = signed.metadata?.synza_purchase_id;
  if (claim !== undefined && source.purchaseId !== undefined && claim !== source.purchaseId)
    return yield* conflict(source, source.purchaseId);
  if (claim !== undefined && !isPurchaseId(claim))
    return yield* new PaymentReferenceConflict({
      reason: "Invalid",
      links: { sessionId: resourceId },
    });
  const result: PaymentSource = { ...source, purchaseId: source.purchaseId ?? claim };
  return result;
});

function contradictsIntent(input: Record<string, unknown>, intent: Intent) {
  if (contradictsTerms(input, intent.customer, intent.currency, intent.amount)) return true;

  if (input.amount_received !== undefined && input.amount_received !== intent.amount_received) {
    if (input.amount_received !== 0 || !unfinished(input.status)) return true;
  }
  return (
    ((input.status === "succeeded" || input.status === "canceled") &&
      input.status !== intent.status) ||
    (input.cancellation_reason != null &&
      input.cancellation_reason !== intent.cancellation_reason) ||
    (input.metadata !== undefined &&
      (!Predicate.isObject(input.metadata) ||
        (input.metadata.synza_purchase_id !== undefined &&
          input.metadata.synza_purchase_id !== intent.metadata?.synza_purchase_id)))
  );
}

const unfinished = Schema.is(
  Schema.Literals([
    "processing",
    "requires_capture",
    "requires_action",
    "requires_confirmation",
    "requires_payment_method",
  ]),
);

function contradictsSession(input: Record<string, unknown>, session: Session) {
  if (
    (input.mode !== undefined && input.mode !== session.mode) ||
    (input.customer !== undefined &&
      referenceId(input.customer) !== referenceId(session.customer)) ||
    (input.currency !== undefined && input.currency !== session.currency) ||
    (input.amount_total !== undefined && input.amount_total !== session.amount_total) ||
    (input.status !== undefined && input.status !== session.status)
  )
    return true;

  if (
    input.payment_status !== undefined &&
    input.payment_status !== "unpaid" &&
    input.payment_status !== session.payment_status
  )
    return true;
  return (
    (input.client_reference_id != null &&
      input.client_reference_id !== session.client_reference_id) ||
    (input.payment_intent != null &&
      (!validId(referenceId(input.payment_intent)) ||
        referenceId(input.payment_intent) !== referenceId(session.payment_intent))) ||
    (input.line_items !== undefined && !consistentItems(input.line_items, session.line_items))
  );
}

function consistentItems(signed: unknown, current: unknown) {
  if (!isItems(signed)) return false;
  if (current === undefined || current === signed) return true;
  if (
    !isItems(current) ||
    signed.has_more !== current.has_more ||
    signed.data.length !== current.data.length
  )
    return false;
  return signed.data.every((item, index) => {
    const other = current.data[index];
    return (
      item.price.id === other.price.id &&
      item.price.currency === other.price.currency &&
      item.currency === other.currency &&
      item.quantity === other.quantity
    );
  });
}

const expandedIntent = Effect.fnUntraced(function* (session: Session) {
  const intent = session.payment_intent;
  if (intent == null || validId(intent)) return undefined;
  if (!isIntent(intent) || !validId(intent.id) || !compatibleIntent(session, intent))
    return yield* invalidResponse(session.id, "payment_intent");
  return intent;
});

export const sessionEvidence = Effect.fnUntraced(function* (session: Session) {
  const expanded = yield* expandedIntent(session);
  const links = { sessionId: session.id, intentId: referenceId(session.payment_intent) };
  const claim = expanded?.metadata?.synza_purchase_id;
  const purchaseId = session.client_reference_id ?? claim;
  if (purchaseId !== undefined && !isPurchaseId(purchaseId))
    return yield* new PaymentReferenceConflict({ reason: "Invalid", links });
  if (claim !== undefined && claim !== purchaseId) return yield* conflict(links, purchaseId);
  return { ...links, session, expanded, purchaseId } satisfies PaymentSource;
});

const invoiceCancellationReason = Schema.is(Schema.Literals(["void_invoice", "failed_invoice"]));

export function isInvoiceCancellation(intent: Intent) {
  return intent.status === "canceled" && invoiceCancellationReason(intent.cancellation_reason);
}

export function mismatch(payment: StripePayment, field: string, cause?: unknown) {
  return new PaymentMismatch({
    purchaseId: payment.terms.purchaseId,
    field,
    cause,
  });
}

export function conflict({ sessionId, intentId }: PaymentReferences, purchaseId?: string) {
  return new PaymentReferenceConflict({
    reason: "Conflicting",
    links: { sessionId, intentId },
    purchaseId,
  });
}

export const isPurchaseId = Schema.is(Schema.String.check(Schema.isUUID()));
const amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const intentSchema = Schema.Struct({
  object: Schema.Literal("payment_intent"),
  id: Schema.String,
  customer: Schema.Unknown,
  currency: Schema.String,
  amount,
  amount_received: amount,
  status: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  cancellation_reason: Schema.optional(Schema.NullOr(Schema.String)),
  next_action: Schema.optional(Schema.Unknown),
  client_secret: Schema.optional(Schema.Unknown),
});
type Intent = typeof intentSchema.Type;
const isIntentPayment = Schema.is(intentSchema);
const hasValidAction = Schema.is(
  Schema.Struct({
    next_action: Schema.optional(Schema.NullOr(Schema.Struct({ type: Schema.String }))),
  }),
);
export function isIntent(input: unknown): input is Intent {
  return isIntentPayment(input) && hasValidAction(input);
}

const sessionSchema = Schema.Struct({
  object: Schema.Literal("checkout.session"),
  id: Schema.String,
  customer: Schema.Unknown,
  currency: Schema.NullOr(Schema.String),
  mode: Schema.String,
  status: Schema.NullOr(Schema.String),
  payment_status: Schema.String,
  amount_total: Schema.NullOr(amount),
  client_reference_id: Schema.optional(Schema.NullOr(Schema.String)),
  payment_intent: Schema.Unknown,
  line_items: Schema.optional(Schema.Unknown),
  success_url: Schema.optional(Schema.NullOr(Schema.String)),
  cancel_url: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
});
type Session = typeof sessionSchema.Type;
export const isSession = Schema.is(sessionSchema);

const isItems = Schema.is(
  Schema.Struct({
    object: Schema.Literal("list"),
    has_more: Schema.Boolean,
    data: Schema.Array(
      Schema.Struct({
        price: Schema.Struct({ id: Schema.String, currency: Schema.String }),
        currency: Schema.String,
        quantity: Schema.Int,
      }),
    ),
  }),
);

export type PaymentReferences = {
  readonly sessionId?: string | undefined;
  readonly intentId?: string | undefined;
};

export type StripePayment = PaymentReferences & {
  readonly terms: PurchaseTerms;
  readonly stripeCustomerId: string;
  readonly stripePriceId?: string | undefined;
};

export type PaymentClaim = PaymentReferences & {
  readonly purchaseId?: string | undefined;
};

export type PaymentSource = PaymentClaim &
  (
    | { readonly intent: Intent; readonly session?: undefined; readonly expanded?: undefined }
    | {
        readonly session: Session;
        readonly expanded?: Intent | undefined;
        readonly intent?: Intent | undefined;
      }
  );

export class PaymentMismatch extends Data.TaggedError("PaymentMismatch")<{
  purchaseId: string;
  field: string;
  cause?: unknown;
}> {}

export class PaymentReferenceConflict extends Data.TaggedError("PaymentReferenceConflict")<{
  reason: "Missing" | "Invalid" | "Conflicting";
  links: PaymentReferences;
  purchaseId?: string | undefined;
}> {}
