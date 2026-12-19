/* Authenticate browser commands and forward raw webhook requests to the configured provider. */
import { Effect, Schema, Struct } from "effect";

import { upsertCustomer } from "#customer/operations.ts";
import { purchase } from "#purchase/operations.ts";
import type { BillingContext } from "#setup/context.ts";

import { purchaseFields } from "./commands.ts";
import { approveCheckout } from "./destinations.ts";
import { SynzaError, toSynzaError } from "./error.ts";

type Customer = {
  readonly id: string;
  readonly email?: string;
  readonly name?: string;
  readonly metadata?: Record<string, string>;
};

export type Identify = (command: {
  readonly request: Request;
  readonly action: "purchase";
  readonly input: typeof Purchase.Type;
}) => Customer | null | Promise<Customer | null>;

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
  if (!webhook && url.pathname !== `${root}/api/purchase`)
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
  const input = yield* Schema.decodeUnknownEffect(Purchase)(body, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => new SynzaError("INVALID_INPUT")));
  const customerId = yield* authorize(ctx, request, input);
  const result = yield* purchase(ctx, { ...input, customerId });
  return Response.json(result);
});

// @lat: [[customer#Identify HTTP requests]]
const authorize = Effect.fnUntraced(function* (
  ctx: BillingContext,
  request: Request,
  input: typeof Purchase.Type,
) {
  const { identify } = ctx;
  if (!identify) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  yield* approveCheckout(ctx.destinations, input);
  const customer = yield* Effect.tryPromise({
    try: async () => identify({ request, action: "purchase", input }),
    catch: (error) =>
      error instanceof SynzaError && error.code === "FORBIDDEN"
        ? new SynzaError("FORBIDDEN")
        : new SynzaError("INTERNAL_ERROR"),
  });
  if (!customer) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  const { id, email, name, metadata } = customer;
  if (input.customerId !== undefined && input.customerId !== id)
    return yield* Effect.fail(new SynzaError("FORBIDDEN"));
  yield* upsertCustomer(ctx, { id, email, name, metadata });
  return id;
});

const Purchase = Schema.Struct({
  customerId: Schema.optionalKey(Schema.NonEmptyString),
  ...Struct.map(purchaseFields, Schema.optionalKey),
  interaction: Schema.optionalKey(Schema.Literals(["interactive", "hosted"])),
}).check(
  Schema.makeFilter(({ planId, purchaseId, requestId, quantity }) =>
    purchaseId === undefined
      ? planId !== undefined
      : planId === undefined && requestId === undefined && quantity === undefined,
  ),
);

function errorResponse(error: SynzaError) {
  const { code, message, status } = error;
  return Response.json(
    { code, message },
    { status, headers: code === "METHOD_NOT_ALLOWED" ? { Allow: "POST" } : {} },
  );
}
