/* Authenticate browser commands and forward raw webhook requests to the configured provider. */
import { Effect } from "effect";

import type { BillingContext } from "#setup/context.ts";
import type { PaymentAction } from "#setup/provider.ts";

import { resolveCommand } from "./authorization.ts";
import type { BrowserCommand, Command, Requests, Results } from "./commands.ts";
import { errors, isServerCode, SynzaError } from "./error.ts";
import { failure } from "./failure.ts";
import type { ClassifiedFailure } from "./failure.ts";
import { notify, notifyCustomer } from "./notifications.ts";

interface Endpoint {
  readonly path: string;
  readonly execute: (
    ctx: BillingContext,
    request: Request,
    body: unknown,
  ) => Effect.Effect<object, ClassifiedFailure>;
}

// @lat: [[billingApi#Client commands]]
export const handleRequest = Effect.fnUntraced(function* (
  ctx: BillingContext,
  request: Request,
  clientCommands: readonly Endpoint[],
) {
  const url = new URL(request.url);
  const root = ctx.basePath === "/" ? "" : ctx.basePath;
  const route =
    url.pathname === `${root}/webhook`
      ? "webhook"
      : clientCommands.find(({ path }) => url.pathname === `${root}${path}`);
  if (!route) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  if (request.method !== "POST") return yield* Effect.fail(new SynzaError("METHOD_NOT_ALLOWED"));

  // @lat: [[webhookProcessing#Delivery verification]]
  if (route === "webhook") {
    // @lat: [[webhook#Handler execution]]
    yield* ctx.provider.webhook(request, ({ changed, invoice }) =>
      Effect.gen(function* () {
        if (changed) yield* notifyCustomer(ctx, changed);
        if (invoice) yield* notify(ctx.on, invoice);
      }),
    );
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

  const output = yield* route.execute(ctx, request, body);
  return Response.json(output);
});

// @lat: [[billingApi#Client commands]]
export function defineEndpoint<
  A extends keyof Requests,
  Input extends Requests[A],
  Invalid,
  Failure,
>(endpoint: {
  command: BrowserCommand<A>;
  input: (body: unknown) => Effect.Effect<Input, Invalid>;
  execute: (
    ctx: BillingContext,
    input: Input & { customerId: string },
    resolved: Effect.Success<ReturnType<typeof resolveCommand>>,
  ) => Effect.Effect<Results<PaymentAction>[NoInfer<A>], Failure>;
}) {
  return {
    path: endpoint.command.path,
    execute: Effect.fnUntraced(function* (ctx: BillingContext, request: Request, body: unknown) {
      const input = yield* endpoint.input(body);
      // Keep the decoded input separate from the copy given to the host.
      // The decoder and action share A. TypeScript loses that relation in the union.
      const command = { action: endpoint.command.action, input: { ...input } } as Command;
      const resolved = yield* resolveCommand(ctx, request, command);
      const result = yield* endpoint.execute(
        ctx,
        { ...input, customerId: resolved.caller.customer.customerId },
        resolved,
      );
      // @lat: [[billingApi#Shared representations]]
      // Check a snapshot so serialization cannot reread provider getters.
      const output = structuredClone(result);
      if (!endpoint.command.accepts(output))
        return yield* Effect.fail(new SynzaError("INTERNAL_ERROR"));
      if ("requiredAction" in output) {
        yield* ctx
          .validateAction(output.requiredAction)
          .pipe(Effect.mapError((cause) => failure("INTERNAL_ERROR", cause)));
      }
      return output;
    }),
  };
}

// @lat: [[billingApi#Shared errors]]
export function errorResponse(error: SynzaError) {
  const code = isServerCode(error.code) ? error.code : "INTERNAL_ERROR";
  const { status, message } = errors[code];
  return Response.json(
    { code, message },
    { status, headers: code === "METHOD_NOT_ALLOWED" ? { Allow: "POST" } : {} },
  );
}
