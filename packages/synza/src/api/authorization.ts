/* Resolve the authorized Customer and validate the profile before HTTP command execution. */
import { Effect } from "effect";

import { decodeProfile } from "#customer/input.ts";
import type { Customer } from "#customer/read.ts";
import type { BillingContext } from "#setup/context.ts";

import type { Command } from "./commands.ts";
import { approveCheckout } from "./destinations.ts";
import { SynzaError } from "./error.ts";
import { failure } from "./failure.ts";

export type Identify = (
  command: Command & { readonly request: Request },
) => Customer | null | Promise<Customer | null>;

// @lat: [[customer#Identify HTTP requests]]
export const authorize = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "identify" | "destinations">,
  request: Request,
  command: Command,
) {
  const destinations = yield* approveCheckout(
    ctx.destinations,
    command.action === "subscribe" || command.action === "purchase" ? command.input : {},
  );
  const { id, customer } = yield* identifyCustomer(ctx, request, command);
  const { email, name, metadata } = customer;
  const profile = yield* decodeProfile({ id, email, name, metadata });
  return {
    destinations,
    caller: {
      kind: "http" as const,
      profile,
      authorize: ({ action, planId }: { action: "cancel" | "resume"; planId: string }) =>
        identifyCustomer(ctx, request, { action, input: { planId, customerId: id } }).pipe(
          Effect.asVoid,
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
