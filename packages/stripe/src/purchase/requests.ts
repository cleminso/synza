/* Communicate with Stripe and interpret responses. */
import { Data, Effect, Option, Predicate, Redacted, Result } from "effect";
import Stripe from "stripe";

import type { PurchaseTerms } from "synza/plugin";

import { options, stripeError } from "#setup/protocol.ts";

// @lat: [[stripe#Payment route selection]]
export const defaultCard = Effect.fnUntraced(function* (client: Stripe, customer: string) {
  const result = yield* read(customer, "default card read", () =>
    client.customers.retrieve(
      customer,
      { expand: ["invoice_settings.default_payment_method"] },
      options,
    ),
  );
  if (result?.object !== "customer" || result.deleted || result.id !== customer) {
    return yield* invalidResponse(customer, "Customer identity");
  }
  const method = result.invoice_settings?.default_payment_method;
  if (method === null) return Option.none<string>();
  if (!method || typeof method === "string" || method.object !== "payment_method" || !method.id) {
    return yield* invalidResponse(customer, "invoice_settings.default_payment_method");
  }
  return method.type === "card" && id(method.customer) === customer
    ? Option.some(method.id)
    : Option.none<string>();
});

// @lat: [[stripe#Operation identity and correlation]]
export const dispatch = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & DispatchRoute,
) {
  const resource = payment.route === "checkout" ? "Checkout Session" : "PaymentIntent";
  const { purchaseId, currency, amount } = payment.terms;
  const { stripeCustomerId: customer } = payment;
  const metadata = { synza_purchase_id: purchaseId };
  const create = { ...options, idempotencyKey: `purchase:${purchaseId}` };
  const failed = (cause: unknown) =>
    new PaymentDispatchUnknown({ purchaseId, resource, cause: Redacted.make(stripeError(cause)) });
  if (payment.route === "checkout") {
    const session = yield* Effect.tryPromise({
      try: () =>
        client.checkout.sessions.create(
          {
            mode: "payment",
            customer,
            client_reference_id: purchaseId,
            payment_intent_data: { metadata },
            line_items: [{ price: payment.stripePriceId, quantity: 1 }],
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
    return yield* Effect.fromResult(sessionLinks(session));
  }
  const intent = yield* Effect.tryPromise({
    try: () =>
      client.paymentIntents
        .create(
          {
            customer,
            amount: Number(amount),
            currency,
            metadata,
            payment_method: payment.cardId,
            confirm: true,
            use_stripe_sdk: true,
            automatic_payment_methods: { enabled: true, allow_redirects: "never" },
          },
          create,
        )
        .catch((error: unknown) => {
          if (error instanceof Stripe.errors.StripeCardError && error.payment_intent)
            return error.payment_intent;
          throw error;
        }),
    catch: failed,
  });
  if (intent?.object !== "payment_intent" || typeof intent.id !== "string" || !intent.id.trim())
    return yield* new PaymentDispatchUnknown({ purchaseId, resource });
  return { sessionId: Option.none(), intentId: Option.some(intent.id) };
});

// @lat: [[stripe#Operation identity and correlation]]
export const locate = Effect.fnUntraced(function* (
  client: Stripe,
  kind: "payment_intent" | "checkout.session",
  resourceId: string,
) {
  if (kind === "payment_intent") {
    const intent = yield* readIntent(client, resourceId);
    const purchaseId = intent.metadata?.synza_purchase_id;
    const session = purchaseId
      ? Option.none<Stripe.Checkout.Session>()
      : yield* unique(
          (page) => client.checkout.sessions.list({ payment_intent: resourceId, ...page }, options),
          (item) => item.mode === "payment" && id(item.payment_intent) === resourceId,
          "Checkout Sessions",
          { intentId: resourceId },
        );
    return {
      purchaseId: Option.fromNullishOr(
        purchaseId || Option.getOrUndefined(session)?.client_reference_id,
      ),
      links: {
        sessionId: Option.map(session, (item) => item.id),
        intentId: Option.some(resourceId),
      },
      resources: { intent },
    };
  }
  const session = yield* readSession(client, resourceId);
  if (session.mode !== "payment") return yield* invalidResponse(resourceId, "Checkout mode");
  const links = yield* Effect.fromResult(sessionLinks(session));
  const intentId = Option.getOrNull(links.intentId);
  const intent =
    !session.client_reference_id && intentId ? yield* readIntent(client, intentId) : undefined;
  return {
    purchaseId: Option.fromNullishOr(
      session.client_reference_id || intent?.metadata?.synza_purchase_id,
    ),
    links,
    resources: intent ? { session, intent } : { session },
  };
});

// @lat: [[stripe#Operation identity and correlation]]
export const findIntent = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & Links,
  known?: Resources,
) {
  const {
    terms: { purchaseId },
    stripeCustomerId,
    intentId,
  } = payment;
  if (Option.isSome(intentId)) return yield* readIntent(client, intentId.value, known);
  const found = yield* unique(
    (page) => client.paymentIntents.list({ customer: stripeCustomerId, ...page }, options),
    (item) => item.metadata?.synza_purchase_id === purchaseId,
    "PaymentIntents",
    { purchaseId },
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
    stripeCustomerId,
    sessionId,
  } = payment;
  if (Option.isSome(sessionId)) return yield* readSession(client, sessionId.value, known);
  // Without a retained Session, check all Customer matches, not just the incoming Intent.
  const found = yield* unique(
    (page) => client.checkout.sessions.list({ customer: stripeCustomerId, ...page }, options),
    (item) =>
      item.client_reference_id === purchaseId ||
      Option.contains(expectedIntent, id(item.payment_intent)),
    "Checkout Sessions",
    { purchaseId },
  );
  if (Option.isNone(found))
    return yield* new PaymentNotLocated({ resource: "Checkout Session", purchaseId });
  return found.value;
});

export const readLineItems = (client: Stripe, sessionId: string) =>
  read(sessionId, "read Checkout line items", () =>
    client.checkout.sessions.listLineItems(sessionId, {}, options),
  );

export const readIntent = Effect.fnUntraced(function* (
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
    client.checkout.sessions.retrieve(sessionId, {}, options),
  );
  if (session?.object !== "checkout.session" || session.id !== sessionId)
    return yield* invalidResponse(sessionId, "Checkout Session identity");
  return session;
});

// The SDK iterator treats an omitted has_more as proof that the list ended.
const unique = Effect.fnUntraced(function* <A extends { id: string }>(
  list: (page: { starting_after?: string }) => PromiseLike<Stripe.ApiList<A>>,
  matches: (item: A) => boolean,
  resources: "PaymentIntents" | "Checkout Sessions",
  reference: PaymentReference,
) {
  const key = "purchaseId" in reference ? reference.purchaseId : reference.intentId;
  let found = Option.none<A>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const page = yield* read(key, resources, () => list(cursor ? { starting_after: cursor } : {}));
    if (page?.object !== "list" || !Array.isArray(page.data) || typeof page.has_more !== "boolean")
      return yield* invalidResponse(key, resources);
    for (const item of page.data) {
      if (typeof item?.id !== "string" || !item.id.trim())
        return yield* invalidResponse(key, resources);
      if (!matches(item)) continue;
      if (Option.isSome(found)) return yield* new MultiplePaymentMatches({ resources, reference });
      found = Option.some(item);
    }
    if (!page.has_more) return found;
    cursor = page.data.at(-1)?.id;
    if (!cursor || cursors.has(cursor)) return yield* invalidResponse(key, resources);
    cursors.add(cursor);
  }
});

// @lat: [[boundaries#Failures and diagnostics]]
function read<A>(resourceId: string, operation: string, request: () => PromiseLike<A>) {
  return Effect.tryPromise({
    try: request,
    catch(failure) {
      const cause = stripeError(failure);
      // Stripe wraps JSON parse failures in StripeAPIError. The exception can contain the raw body.
      if (
        cause instanceof Stripe.errors.StripeAPIError &&
        Predicate.hasProperty(cause.raw, "exception") &&
        cause.raw.exception instanceof SyntaxError
      )
        return new InvalidStripeResponse({
          resourceId,
          field: "JSON",
          cause: Redacted.make(cause),
        });
      return new StripeReadFailed({ operation, resourceId, cause: Redacted.make(cause) });
    },
  });
}

export function id(value: string | { id: string } | null) {
  return typeof value === "string" ? value : (value?.id ?? null);
}

export function sessionLinks(
  session: Stripe.Checkout.Session,
): Result.Result<Links, InvalidStripeResponse> {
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

export type DispatchRoute =
  | { readonly route: "direct"; readonly stripeCustomerId: string; readonly cardId: string }
  | {
      readonly route: "checkout";
      readonly stripeCustomerId: string;
      readonly successUrl: string;
      readonly cancelUrl: string;
    };

export type Payment = {
  readonly terms: PurchaseTerms;
  readonly stripeCustomerId: string;
} & ({ readonly route: "direct" } | { readonly route: "checkout"; readonly stripePriceId: string });

interface PaymentResource {
  purchaseId: string;
  resource: "Checkout Session" | "PaymentIntent";
}
class PaymentDispatchUnknown extends Data.TaggedError("PaymentDispatchUnknown")<
  PaymentResource & { cause?: Redacted.Redacted<Stripe.errors.StripeError> }
> {}
class PaymentNotLocated extends Data.TaggedError("PaymentNotLocated")<PaymentResource> {}
export class InvalidStripeResponse extends Data.TaggedError("InvalidStripeResponse")<{
  resourceId: string;
  field: string;
  cause?: Redacted.Redacted<Stripe.errors.StripeAPIError>;
}> {}
type PaymentReference = { purchaseId: string } | { intentId: string };

class MultiplePaymentMatches extends Data.TaggedError("MultiplePaymentMatches")<{
  resources: "Checkout Sessions" | "PaymentIntents";
  reference: PaymentReference;
}> {}
class StripeReadFailed extends Data.TaggedError("StripeReadFailed")<{
  resourceId: string;
  operation: string;
  cause: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}

export const invalidResponse = (resourceId: string, field: string) =>
  new InvalidStripeResponse({ resourceId, field });

export interface Resources {
  readonly intent?: Stripe.PaymentIntent;
  readonly session?: Stripe.Checkout.Session;
}
