/* Communicate with Stripe and interpret responses. */
import { Data, Effect, Option, Redacted, Result, Schema } from "effect";
import Stripe from "stripe";

import type { PaymentRoute, PurchaseTerms } from "synza/provider";

import { options, stripeError } from "#setup/protocol.ts";
import { id, invalidResponse, read, validId, validPage } from "#setup/read.ts";
import type { InvalidStripeResponse } from "#setup/read.ts";

// @lat: [[stripe#Operation identity and correlation]]
export const createSession = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & Extract<PaymentRoute, { route: "checkout" }>,
) {
  const resource = "Checkout Session";
  const { purchaseId } = payment.terms;
  const { customerRef: customer } = payment;
  const metadata = { synza_purchase_id: purchaseId };
  const create = { ...options, idempotencyKey: `purchase:${purchaseId}` };
  const failed = (cause: unknown) =>
    new PaymentDispatchUnknown({ purchaseId, resource, cause: Redacted.make(stripeError(cause)) });
  const session = yield* Effect.tryPromise({
    try: () =>
      client.checkout.sessions.create(
        {
          mode: "payment",
          customer,
          client_reference_id: purchaseId,
          payment_intent_data: { metadata },
          expand: ["line_items"],
          line_items: [{ price: payment.priceId, quantity: Number(payment.terms.quantity) }],
          success_url: payment.successUrl,
          cancel_url: payment.cancelUrl,
        },
        create,
      ),
    catch: failed,
  });
  if (
    session?.object !== "checkout.session" ||
    typeof session.id !== "string" ||
    !session.id.trim()
  )
    return yield* new PaymentDispatchUnknown({ purchaseId, resource });
  // A malformed Intent reference does not invalidate the Session identity.
  const links = sessionLinks(session);
  if (Result.isFailure(links))
    return {
      links: { sessionId: Option.some(session.id), intentId: Option.none<string>() },
      invalidIntent: links.failure,
    };
  return { links: links.success, resources: { session } };
});

// @lat: [[stripe#Operation identity and correlation]]
export const createIntent = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & Extract<PaymentRoute, { route: "direct" }>,
) {
  const resource = "PaymentIntent";
  const { purchaseId, currency, amount } = payment.terms;
  const intent = yield* Effect.tryPromise({
    try: () =>
      client.paymentIntents
        .create(
          {
            customer: payment.customerRef,
            amount: Number(amount),
            currency,
            metadata: { synza_purchase_id: purchaseId },
            payment_method: payment.methodId,
            confirm: true,
            ...(payment.terms.interaction === "unattended"
              ? { off_session: true }
              : { use_stripe_sdk: true }),
            automatic_payment_methods: { enabled: true, allow_redirects: "never" },
          },
          { ...options, idempotencyKey: `purchase:${purchaseId}` },
        )
        .catch((error: unknown) => {
          if (error instanceof Stripe.errors.StripeCardError && error.payment_intent)
            return error.payment_intent;
          throw error;
        }),
    catch: (cause) =>
      new PaymentDispatchUnknown({
        purchaseId,
        resource,
        cause: Redacted.make(stripeError(cause)),
      }),
  });
  if (intent?.object !== "payment_intent" || typeof intent.id !== "string" || !intent.id.trim())
    return yield* new PaymentDispatchUnknown({ purchaseId, resource });
  return {
    links: { sessionId: Option.none<string>(), intentId: Option.some(intent.id) },
    resources: { intent },
  };
});

// @lat: [[stripe#Verification by operation#Purchase payments]]
export const paymentSource = Effect.fnUntraced(function* (
  client: Stripe,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
  input: unknown,
) {
  if (kind === "payment_intent") {
    const snapshot = decodeIntent(input);
    const intent = Option.isSome(snapshot) ? snapshot.value : yield* readIntent(client, resourceId);
    const reference = intent.metadata?.synza_purchase_id;
    let signedReference: string | undefined;
    if (Option.isNone(snapshot)) {
      const signed = yield* partialIntent(input).pipe(
        Effect.mapError(() => invalidResponse(resourceId, "Intent snapshot")),
      );
      signedReference = signed.metadata?.synza_purchase_id;
      if (
        (signed.customer !== undefined && signed.customer !== id(intent.customer)) ||
        (signed.currency !== undefined && signed.currency !== intent.currency) ||
        (signedReference !== undefined &&
          reference !== undefined &&
          signedReference !== reference) ||
        (signed.status === "canceled" && intent.status !== "canceled") ||
        (signed.status === "succeeded" &&
          (intent.status !== "succeeded" ||
            (signed.amount !== undefined && signed.amount !== intent.amount) ||
            (signed.amount_received !== undefined &&
              signed.amount_received !== intent.amount_received)))
      )
        return yield* invalidResponse(resourceId, "Intent snapshot conflict");
    }
    return {
      purchaseId: Option.fromNullishOr(signedReference ?? reference),
      links: { sessionId: Option.none<string>(), intentId: Option.some(resourceId) },
      resources: { intent },
    };
  }
  const snapshot = decodeSession(input);
  const session = Option.isSome(snapshot) ? snapshot.value : yield* readSession(client, resourceId);
  if (session.mode !== "payment") return yield* invalidResponse(resourceId, "Checkout mode");
  let signedItems: typeof lineItems.Type | undefined;
  let signedIntent: typeof expandedReference.Type | undefined;
  if (Option.isNone(snapshot)) {
    const signed = yield* partialSession(input).pipe(
      Effect.mapError(() => invalidResponse(resourceId, "Checkout snapshot")),
    );
    signedItems = signed.line_items;
    if (signed.payment_intent && typeof signed.payment_intent === "object")
      signedIntent = signed.payment_intent;
    if (
      (signed.customer !== undefined && signed.customer !== id(session.customer)) ||
      (signed.currency != null && signed.currency !== session.currency) ||
      (signed.client_reference_id != null &&
        signed.client_reference_id !== session.client_reference_id) ||
      (signed.payment_intent != null && id(signed.payment_intent) !== id(session.payment_intent)) ||
      (signedIntent && signed.payment_status === "paid" && signedIntent.status !== "succeeded") ||
      (signed.status === "complete" &&
        (session.status !== "complete" ||
          (signed.amount_total != null && signed.amount_total !== session.amount_total) ||
          (signed.payment_status != null &&
            signed.payment_status !== "unpaid" &&
            signed.payment_status !== session.payment_status)))
    )
      return yield* invalidResponse(resourceId, "Checkout snapshot conflict");
  }
  return {
    purchaseId: Option.fromNullishOr(session.client_reference_id),
    links: yield* Effect.fromResult(sessionLinks(session)),
    resources: { session, signedItems, signedIntent },
  };
});

const metadata = Schema.optionalKey(
  Schema.Struct({ synza_purchase_id: Schema.optionalKey(Schema.String) }),
);
// A read can supply missing evidence but cannot replace a conflicting signed reference.
const partialIntent = Schema.decodeUnknownEffect(
  Schema.Struct({
    customer: Schema.optionalKey(Schema.NullOr(Schema.String)),
    currency: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.String),
    amount: Schema.optionalKey(Schema.Int),
    amount_received: Schema.optionalKey(Schema.Int),
    metadata,
  }),
);
const lineItems = Schema.Struct({
  has_more: Schema.Boolean,
  data: Schema.Array(
    Schema.Struct({
      price: Schema.Struct({ id: Schema.String, currency: Schema.String }),
      quantity: Schema.Int,
      currency: Schema.String,
    }),
  ),
});
const intentSnapshot = Schema.Struct({
  object: Schema.Literal("payment_intent"),
  id: Schema.NonEmptyString,
  customer: Schema.NullOr(Schema.String),
  currency: Schema.String,
  amount: Schema.Int,
  amount_received: Schema.Int,
  status: Schema.Literals(["succeeded", "canceled"]),
  metadata,
  cancellation_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
// The Session may have settled since this expanded Intent was observed.
const expandedReference = Schema.Struct({
  ...intentSnapshot.fields,
  status: Schema.Literals([
    "succeeded",
    "canceled",
    "processing",
    "requires_action",
    "requires_capture",
    "requires_confirmation",
    "requires_payment_method",
  ]),
});
const partialSession = Schema.decodeUnknownEffect(
  Schema.Struct({
    line_items: Schema.optionalKey(lineItems),
    status: Schema.optionalKey(Schema.String),
    amount_total: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    customer: Schema.optionalKey(Schema.NullOr(Schema.String)),
    currency: Schema.optionalKey(Schema.NullOr(Schema.String)),
    client_reference_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
    payment_intent: Schema.optionalKey(
      Schema.NullOr(Schema.Union([Schema.String, expandedReference])),
    ),
    payment_status: Schema.optionalKey(Schema.String),
  }),
);

// Only terminal evidence can replace a current provider read.
const decodeIntent = Schema.decodeUnknownOption(intentSnapshot);
const sessionSnapshot = Schema.Struct({
  object: Schema.Literal("checkout.session"),
  id: Schema.NonEmptyString,
  mode: Schema.Literal("payment"),
  customer: Schema.NullOr(Schema.String),
  currency: Schema.String,
  client_reference_id: Schema.NullOr(Schema.String),
  status: Schema.Literal("complete"),
  payment_status: Schema.Literals(["paid", "no_payment_required"]),
  amount_total: Schema.Int,
  payment_intent: Schema.NullOr(Schema.Union([Schema.String, intentSnapshot])),
  line_items: Schema.optionalKey(lineItems),
});
const decodeSession = Schema.decodeUnknownOption(sessionSnapshot);
export type Intent =
  | Stripe.PaymentIntent
  | (typeof intentSnapshot.Type & { next_action?: never; client_secret?: never });
export type Session =
  | Stripe.Checkout.Session
  | (typeof sessionSnapshot.Type & { success_url?: never; cancel_url?: never; url?: never });

// @lat: [[stripe#Operation identity and correlation]]
export const discoverPayment = Effect.fnUntraced(function* (
  client: Stripe,
  source: Effect.Success<ReturnType<typeof paymentSource>>,
) {
  const { links, resources } = source;
  if (resources.intent) {
    const intent = resources.intent;
    const resourceId = intent.id;
    const sessions = yield* read(resourceId, "Checkout Sessions", () =>
      client.checkout.sessions.list({ payment_intent: resourceId }, options),
    );
    const session = yield* Effect.fromResult(
      unique(
        sessions,
        (item) => item.mode === "payment" && id(item.payment_intent) === resourceId,
        "Checkout Sessions",
        { intentId: resourceId },
      ),
    );
    return {
      purchaseId: Option.flatMap(session, (item) => Option.fromNullishOr(item.client_reference_id)),
      links: { sessionId: Option.map(session, (item) => item.id), intentId: links.intentId },
      resources: { intent, sessions },
    };
  }
  if (Option.isNone(links.intentId)) return source;
  const intent = yield* readIntent(client, links.intentId.value);
  return {
    purchaseId: Option.fromNullishOr(intent.metadata?.synza_purchase_id),
    links,
    resources: { ...resources, intent },
  };
});

// @lat: [[stripe#Operation identity and correlation]]
export const invoiceGeneratedIntent = Effect.fnUntraced(function* (client: Stripe, intent: Intent) {
  const page = yield* read(intent.id, "InvoicePayments", () =>
    client.invoicePayments.list(
      {
        payment: { type: "payment_intent", payment_intent: intent.id },
      },
      options,
    ),
  );
  if (!validPage(page)) return yield* invalidResponse(intent.id, "InvoicePayments");
  // An independent payment can be attached to an Invoice. Only the default proves origin.
  return page.data.some(
    (item) =>
      item?.object === "invoice_payment" &&
      item.is_default === true &&
      validId(item.id) &&
      validId(id(item.invoice)) &&
      item.currency === intent.currency &&
      item.payment?.type === "payment_intent" &&
      id(item.payment.payment_intent ?? null) === intent.id,
  );
});

// @lat: [[stripe#Operation identity and correlation]]
export const findIntent = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & Links,
  known?: Resources,
) {
  const {
    terms: { purchaseId },
    customerRef,
    intentId,
  } = payment;
  if (Option.isSome(intentId)) return yield* readIntent(client, intentId.value, known);
  if (known?.intent?.metadata?.synza_purchase_id === purchaseId) return known.intent;
  const page = yield* read(purchaseId, "PaymentIntents", () =>
    client.paymentIntents.list({ customer: customerRef }, options),
  );
  const found = yield* Effect.fromResult(
    unique(page, (item) => item.metadata?.synza_purchase_id === purchaseId, "PaymentIntents", {
      purchaseId,
    }),
  );
  if (Option.isNone(found))
    return yield* new PaymentNotLocated({ resource: "PaymentIntent", purchaseId });
  return found.value;
});

// @lat: [[stripe#Operation identity and correlation]]
export const findSession = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & Links,
  expectedIntent: Option.Option<string>,
  known?: Resources,
) {
  const {
    terms: { purchaseId },
    customerRef,
    sessionId,
  } = payment;
  if (Option.isSome(sessionId)) return yield* readSession(client, sessionId.value, known);
  if (known?.session?.client_reference_id === purchaseId) return known.session;
  // Attribution and settlement use different predicates on the same Intent page.
  const discovered =
    known?.intent && Option.contains(expectedIntent, known.intent.id) ? known.sessions : undefined;
  const page =
    discovered ??
    (yield* read(purchaseId, "Checkout Sessions", () =>
      client.checkout.sessions.list(
        Option.isSome(expectedIntent)
          ? { payment_intent: expectedIntent.value }
          : { customer: customerRef },
        options,
      ),
    ));
  const found = yield* Effect.fromResult(
    unique(
      page,
      (item) =>
        item.client_reference_id === purchaseId ||
        Option.contains(expectedIntent, id(item.payment_intent)),
      "Checkout Sessions",
      { purchaseId },
    ),
  );
  if (Option.isNone(found))
    return yield* new PaymentNotLocated({ resource: "Checkout Session", purchaseId });
  return found.value;
});

export const readLineItems = (client: Stripe, sessionId: string) =>
  read(sessionId, "read Checkout line items", () =>
    client.checkout.sessions.listLineItems(sessionId, {}, options),
  );

const readIntent = Effect.fnUntraced(function* (
  client: Stripe,
  intentId: string,
  known?: Resources,
) {
  if (known?.intent?.id === intentId) return known.intent;
  const intent = yield* read(intentId, "read PaymentIntent", () =>
    client.paymentIntents.retrieve(intentId, {}, options),
  );
  if (intent?.object !== "payment_intent" || intent.id !== intentId)
    return yield* invalidResponse(intentId, "PaymentIntent identity");
  return intent;
});

const readSession = Effect.fnUntraced(function* (
  client: Stripe,
  sessionId: string,
  known?: Resources,
) {
  if (known?.session?.id === sessionId) return known.session;
  const session = yield* read(sessionId, "read Checkout Session", () =>
    client.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] }, options),
  );
  if (session?.object !== "checkout.session" || session.id !== sessionId)
    return yield* invalidResponse(sessionId, "Checkout Session identity");
  return session;
});

// A partial page cannot establish uniqueness. Leave reconciliation to stronger evidence.
function unique<A extends { id: string }>(
  page: Stripe.ApiList<A>,
  matches: (item: A) => boolean,
  resources: "PaymentIntents" | "Checkout Sessions",
  reference: PaymentReference,
): Result.Result<Option.Option<A>, InvalidStripeResponse | PaymentMatchUnresolved> {
  const key = "purchaseId" in reference ? reference.purchaseId : reference.intentId;
  let found = Option.none<A>();
  if (!validPage(page)) return Result.fail(invalidResponse(key, resources));
  if (page.has_more)
    return Result.fail(
      new PaymentMatchUnresolved({ resources, reference, reason: { _tag: "IncompleteResults" } }),
    );
  for (const item of page.data) {
    if (typeof item?.id !== "string" || !item.id.trim())
      return Result.fail(invalidResponse(key, resources));
    if (!matches(item)) continue;
    if (Option.isSome(found))
      return Result.fail(
        new PaymentMatchUnresolved({ resources, reference, reason: { _tag: "MultipleMatches" } }),
      );
    found = Option.some(item);
  }
  return Result.succeed(found);
}

export function sessionLinks(session: Session): Result.Result<Links, InvalidStripeResponse> {
  const intentId = id(session.payment_intent);
  if (session.payment_intent !== null && (typeof intentId !== "string" || !intentId.trim()))
    return Result.fail(invalidResponse(session.id, "payment_intent"));
  return Result.succeed({
    sessionId: Option.some(session.id),
    intentId: Option.fromNullishOr(intentId),
  });
}

export interface Links {
  readonly sessionId: Option.Option<string>;
  readonly intentId: Option.Option<string>;
}

export type Payment = {
  readonly terms: PurchaseTerms;
  readonly customerRef: string;
} & ({ readonly route: "direct" } | { readonly route: "checkout"; readonly priceId: string });

interface PaymentResource {
  purchaseId: string;
  resource: "Checkout Session" | "PaymentIntent";
}
class PaymentDispatchUnknown extends Data.TaggedError("PaymentDispatchUnknown")<
  PaymentResource & { cause?: Redacted.Redacted<Stripe.errors.StripeError> }
> {}
class PaymentNotLocated extends Data.TaggedError("PaymentNotLocated")<PaymentResource> {}
type PaymentReference = { purchaseId: string } | { intentId: string };

class PaymentMatchUnresolved extends Data.TaggedError("PaymentMatchUnresolved")<{
  reason: { _tag: "IncompleteResults" } | { _tag: "MultipleMatches" };
  resources: "Checkout Sessions" | "PaymentIntents";
  reference: PaymentReference;
}> {}

export interface Resources {
  readonly signedIntent?: typeof expandedReference.Type | undefined;
  readonly signedItems?: typeof lineItems.Type | undefined;
  readonly sessions?: Stripe.ApiList<Stripe.Checkout.Session>;
  readonly intent?: Intent;
  readonly session?: Session;
}
