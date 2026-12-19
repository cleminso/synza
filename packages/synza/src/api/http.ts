/* Authenticate browser commands and forward raw webhook requests to the configured provider. */
import { Effect } from "effect";

import { decodeUpsert } from "#customer/operations.ts";
import type { Customer } from "#customer/read.ts";
import { readRequest } from "#purchase/input.ts";
import type { PurchaseRequest } from "#purchase/input.ts";
import { executePurchase } from "#purchase/operations.ts";
import type { BillingContext } from "#setup/context.ts";

import { approveCheckout } from "./destinations.ts";
import { failure } from "./error.ts";
import { errors, SynzaError } from "./publicError.ts";

export type Identify = (command: {
  readonly request: Request;
  readonly action: "purchase";
  readonly input: PurchaseRequest;
}) => Customer | null | Promise<Customer | null>;

// @lat: [[billingApi#Client commands]]
export const handleRequest = Effect.fnUntraced(function* (ctx: BillingContext, request: Request) {
  const url = new URL(request.url);
  const root = ctx.basePath === "/" ? "" : ctx.basePath;
  const webhook = url.pathname === `${root}/webhook`;
  if (!webhook && url.pathname !== `${root}/api/purchase`)
    return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  if (request.method !== "POST") return yield* Effect.fail(new SynzaError("METHOD_NOT_ALLOWED"));

  // @lat: [[webhookProcessing#Delivery verification]]
  if (webhook) {
    yield* ctx.provider.webhook(request);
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
  const input = yield* readRequest(body);
  const { profile, destinations } = yield* authorize(ctx, request, input);
  const result = yield* executePurchase(
    ctx,
    { ...input, customerId: profile.id },
    destinations,
    profile,
  );
  // @lat: [[billingApi#Shared representations]]
  const output = yield* ctx
    .purchaseResponse(result)
    .pipe(Effect.mapError((cause) => failure("INTERNAL_ERROR", cause)));
  return Response.json(output);
});

// @lat: [[customer#Identify HTTP requests]]
const authorize = Effect.fnUntraced(function* (
  ctx: BillingContext,
  request: Request,
  input: PurchaseRequest,
) {
  const { identify } = ctx;
  if (!identify) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  const destinations = yield* approveCheckout(ctx.destinations, input);
  const customer = yield* Effect.tryPromise({
    try: async () => identify({ request, action: "purchase", input: { ...input } }),
    catch: (error) =>
      error instanceof SynzaError && error.code === "FORBIDDEN"
        ? new SynzaError("FORBIDDEN")
        : failure("INTERNAL_ERROR", error),
  });
  if (!customer) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  const { id, email, name, metadata } = customer;
  if (input.customerId !== undefined && input.customerId !== id)
    return yield* Effect.fail(new SynzaError("FORBIDDEN"));
  const profile = yield* decodeUpsert({ id, email, name, metadata });
  return { profile, destinations };
});

// @lat: [[billingApi#Shared errors]]
export function errorResponse({ code }: SynzaError) {
  const [status, message] = errors[code];
  return Response.json(
    { code, message },
    { status, headers: code === "METHOD_NOT_ALLOWED" ? { Allow: "POST" } : {} },
  );
}
