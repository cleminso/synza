/* Communicate with Stripe and interpret responses. */
import { Data, Effect, Option, Redacted, Result } from "effect";
import Stripe from "stripe";

import type { PaymentRoute } from "synza/provider";

import { options, stripeError } from "#setup/protocol.ts";
import { id, invalidResponse, read } from "#setup/read.ts";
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
          line_items: [{ price: payment.priceId, quantity: 1 }],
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
            payment_method: payment.cardId,
            confirm: true,
            use_stripe_sdk: true,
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
    customerRef,
    intentId,
  } = payment;
  if (Option.isSome(intentId)) return yield* readIntent(client, intentId.value, known);
  const found = yield* unique(
    (page) => client.paymentIntents.list({ customer: customerRef, ...page }, options),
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
    customerRef,
    sessionId,
  } = payment;
  if (Option.isSome(sessionId)) return yield* readSession(client, sessionId.value, known);
  // Without a retained Session, check all Customer matches, not just the incoming Intent.
  const found = yield* unique(
    (page) => client.checkout.sessions.list({ customer: customerRef, ...page }, options),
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
    client.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] }, options),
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

export type Payment = {
  readonly terms: {
    readonly purchaseId: string;
    readonly currency: string;
    readonly amount: bigint;
  };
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

class MultiplePaymentMatches extends Data.TaggedError("MultiplePaymentMatches")<{
  resources: "Checkout Sessions" | "PaymentIntents";
  reference: PaymentReference;
}> {}

export interface Resources {
  readonly intent?: Stripe.PaymentIntent;
  readonly session?: Stripe.Checkout.Session;
}
