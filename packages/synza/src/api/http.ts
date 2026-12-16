/* Authenticate browser commands and forward raw webhook requests to the configured provider. */
import { Effect, Schema, Struct } from "effect";

import { upsertCustomer } from "#customer/operations.ts";
import { purchase } from "#purchase/operations.ts";
import type { BillingContext } from "#setup/context.ts";
import { subscribe } from "#subscription/start.ts";

import { purchaseFields, subscriptionOptions } from "./commands.ts";
import { approveCheckout } from "./destinations.ts";
import { SynzaError, toSynzaError } from "./error.ts";

type Customer = {
  readonly id: string;
  readonly email?: string;
  readonly name?: string;
  readonly metadata?: Record<string, string>;
};

type Command =
  | { readonly action: "purchase"; readonly input: typeof Purchase.Type }
  | { readonly action: "subscribe"; readonly input: typeof Subscribe.Type };

export type Identify = (
  command: Command & { readonly request: Request },
) => Customer | null | Promise<Customer | null>;

// @lat: [[billingApi#Shared errors]]
export function handleRequest(ctx: BillingContext, request: Request): Effect.Effect<Response> {
  return dispatch(ctx, request).pipe(
    Effect.catch((error) => Effect.succeed(errorResponse(toSynzaError(error, ctx.errorCode)))),
    Effect.catchDefect(() => Effect.succeed(errorResponse(new SynzaError("INTERNAL_ERROR")))),
  );
}

// @lat: [[billingApi#Client commands]]
const dispatch = Effect.fnUntraced(function* (ctx: BillingContext, request: Request) {
  const url = new URL(request.url);
  const root = ctx.basePath === "/" ? "" : ctx.basePath;
  const webhook = url.pathname === `${root}/webhook`;
  const isPurchase = url.pathname === `${root}/api/purchase`;
  if (!webhook && !isPurchase && url.pathname !== `${root}/api/subscribe`)
    return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  if (request.method !== "POST") return yield* Effect.fail(new SynzaError("METHOD_NOT_ALLOWED"));

  // @lat: [[webhookProcessing#Delivery verification]]
  if (webhook) {
    yield* ctx.provider.webhook(request, ctx.notify);
    return new Response(null, { status: 204 });
  }

  // @lat: [[authorization#Host boundary#HTTP controls]]
  if (request.headers.has("Cookie")) {
    const origin = request.headers.get("Origin");
    if (
      !origin ||
      origin === "null" ||
      (origin !== url.origin && !ctx.approvedRequestOrigins.includes(origin))
    )
      return yield* Effect.fail(new SynzaError("FORBIDDEN"));
  }
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json")
    return yield* Effect.fail(new SynzaError("UNSUPPORTED_MEDIA_TYPE"));
  const body = yield* Effect.tryPromise({
    try: () => request.json(),
    catch: () => new SynzaError("INVALID_INPUT"),
  });
  const command: Command = isPurchase
    ? { action: "purchase", input: yield* decode(Purchase, body) }
    : { action: "subscribe", input: yield* decode(Subscribe, body) };
  const customerId = yield* authorize(ctx, request, command);
  const result =
    command.action === "purchase"
      ? yield* purchase(ctx, { ...command.input, customerId })
      : yield* subscribe(ctx, { ...command.input, customerId });
  return Response.json(result);
});

// @lat: [[customer#Identify HTTP requests]]
const authorize = Effect.fnUntraced(function* (
  ctx: BillingContext,
  request: Request,
  command: Command,
) {
  const { identify } = ctx;
  if (!identify) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  yield* approveCheckout(ctx.destinations, command.input);
  const customer = yield* Effect.tryPromise({
    try: async () => identify({ request, ...command }),
    catch: (error) =>
      error instanceof SynzaError && error.code === "FORBIDDEN"
        ? new SynzaError("FORBIDDEN")
        : new SynzaError("INTERNAL_ERROR"),
  });
  if (!customer) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  const { id, email, name, metadata } = customer;
  if (command.input.customerId !== undefined && command.input.customerId !== id)
    return yield* Effect.fail(new SynzaError("FORBIDDEN"));
  yield* upsertCustomer(ctx, { id, email, name, metadata });
  return id;
});

const customerId = Schema.optionalKey(Schema.NonEmptyString);
const Purchase = Schema.Struct({
  customerId,
  ...Struct.map(purchaseFields, Schema.optionalKey),
}).check(
  Schema.makeFilter(
    ({ planId, purchaseId }) => (planId === undefined) !== (purchaseId === undefined),
  ),
);
const Subscribe = Schema.Struct({
  customerId,
  planId: Schema.NonEmptyString,
  ...Struct.map(subscriptionOptions, Schema.optionalKey),
});

function decode<A>(schema: Schema.Decoder<A>, body: unknown) {
  return Schema.decodeUnknownEffect(schema)(body, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => new SynzaError("INVALID_INPUT")),
  );
}

function errorResponse(error: SynzaError) {
  const { code, message, status } = error;
  return Response.json(
    { code, message },
    { status, headers: code === "METHOD_NOT_ALLOWED" ? { Allow: "POST" } : {} },
  );
}
