/* Authenticate browser commands and forward raw webhook requests to the configured provider. */
import { Effect, Unify } from "effect";

import { notify, notifyCustomer } from "#notifications.ts";
import { purchaseCommand } from "#purchase/http.ts";
import type { BillingContext } from "#setup/context.ts";
import { subscriptionCommands } from "#subscription/http.ts";

import { failure } from "./error.ts";
import { errors, SynzaError } from "./publicError.ts";

const clientCommands = [...subscriptionCommands, purchaseCommand];

// @lat: [[billingApi#Client commands]]
export const handleRequest = Effect.fnUntraced(function* (ctx: BillingContext, request: Request) {
  const url = new URL(request.url);
  const root = ctx.basePath === "/" ? "" : ctx.basePath;
  const webhook = url.pathname === `${root}/webhook`;

  // @lat: [[webhookProcessing#Delivery verification]]
  if (webhook) {
    if (request.method !== "POST") return yield* Effect.fail(new SynzaError("METHOD_NOT_ALLOWED"));
    // @lat: [[webhook#Handler execution]]
    yield* ctx.provider.webhook(request, ({ changed, invoice }) =>
      Effect.gen(function* () {
        if (changed) yield* notifyCustomer(ctx, changed);
        if (invoice) yield* notify(ctx.on, invoice);
      }),
    );
    return new Response(null, { status: 204 });
  }

  const command = clientCommands.find(({ path }) => url.pathname === `${root}${path}`);
  if (!command) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  if (request.method !== "POST") return yield* Effect.fail(new SynzaError("METHOD_NOT_ALLOWED"));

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
  const result = yield* command.execute(ctx, request, body);
  // @lat: [[billingApi#Shared representations]]
  const output = yield* Unify.unify(command.response(ctx)(result)).pipe(
    Effect.mapError((cause) => failure("INTERNAL_ERROR", cause)),
  );
  return Response.json(output);
});

// @lat: [[billingApi#Shared errors]]
export function errorResponse({ code }: SynzaError) {
  const [status, message] = errors[code];
  return Response.json(
    { code, message },
    { status, headers: code === "METHOD_NOT_ALLOWED" ? { Allow: "POST" } : {} },
  );
}
