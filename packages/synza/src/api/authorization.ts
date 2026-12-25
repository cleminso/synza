/* Authorize an HTTP request and accept Customer setup before commercial execution. */
import { Effect } from "effect";

import { decodeProfile } from "#customer/input.ts";
import { acceptCustomer } from "#customer/operations.ts";
import type { Customer } from "#customer/read.ts";
import type { BillingContext } from "#setup/context.ts";

import type { Command } from "./commands.ts";
import { approveCheckout, approvePortal } from "./destinations.ts";
import { SynzaError } from "./error.ts";
import { failure } from "./failure.ts";

export type Identify = (
  command: Command & { readonly request: Request },
) => Customer | null | Promise<Customer | null>;

// @lat: [[customer#Identify HTTP requests]]
export const resolveCommand = Effect.fnUntraced(function* (
  ctx: BillingContext,
  request: Request,
  command: Command,
) {
  const checkout =
    command.action === "subscribe" ||
    command.action === "purchase" ||
    command.action === "addPaymentMethod";
  const destinations = yield* approveCheckout(ctx.destinations, checkout ? command.input : {});
  const returnUrl =
    command.action === "customerPortal"
      ? yield* approvePortal(ctx.destinations, command.input.returnUrl)
      : undefined;
  // Decide from the validated request before the host can mutate its copy.
  const mode =
    command.action === "customerPortal" ||
    command.action === "subscribe" ||
    (command.action === "purchase" && command.input.purchaseId === undefined)
      ? "upsert"
      : "existing";
  const { id, customer: identity } = yield* identifyCustomer(ctx, request, command);
  const { email, name, metadata } = identity;
  const profile = yield* decodeProfile({ id, email, name, metadata });
  const customer = yield* acceptCustomer(ctx, profile, mode);
  return {
    destinations,
    returnUrl,
    caller: {
      customer,
      // @lat: [[billingApi#Customer resolution]]
      authorizeCancel: (planId: string) =>
        Effect.asVoid(
          identifyCustomer(ctx, request, {
            action: "cancel",
            input: { planId, customerId: id },
          }),
        ),
      authorizeResume: (planId: string) =>
        Effect.asVoid(
          identifyCustomer(ctx, request, {
            action: "resume",
            input: { planId, customerId: id },
          }),
        ),
    },
  };
});

// @lat: [[billingApi#Customer resolution]]
const identifyCustomer = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "identify">,
  request: Request,
  command: Command,
) {
  const requestedId = command.input.customerId;
  const { identify } = ctx;
  if (!identify) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  const customer = yield* Effect.tryPromise({
    try: async () => identify({ request, ...command }),
    catch: (error) =>
      error instanceof SynzaError && error.code === "FORBIDDEN"
        ? new SynzaError("FORBIDDEN")
        : failure("INTERNAL_ERROR", error),
  });
  if (!customer) return yield* Effect.fail(new SynzaError("UNAUTHENTICATED"));
  const id = customer.id;
  if (requestedId !== undefined && requestedId !== id)
    return yield* Effect.fail(new SynzaError("FORBIDDEN"));
  return { id, customer };
});
