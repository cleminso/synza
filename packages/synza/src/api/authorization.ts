/* Resolve the authorized Customer and validate the profile before HTTP command execution. */
import { Effect } from "effect";

import { decodeUpsert } from "#customer/operations.ts";
import type { Customer } from "#customer/read.ts";
import type { PurchaseRequest } from "#purchase/input.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SubscribeRequest, RenewalRequest } from "#subscription/api.ts";

import { approveCheckout } from "./destinations.ts";
import { failure } from "./error.ts";
import { SynzaError } from "./publicError.ts";

type Command =
  | { readonly action: "purchase"; readonly input: PurchaseRequest }
  | { readonly action: "cancel" | "resume"; readonly input: RenewalRequest }
  | { readonly action: "subscribe"; readonly input: SubscribeRequest };
export type Identify = (
  command: Command & { readonly request: Request },
) => Customer | null | Promise<Customer | null>;

// @lat: [[customer#Identify HTTP requests]]
export const authorize = Effect.fnUntraced(function* (
  ctx: BillingContext,
  request: Request,
  command: Command,
) {
  const destinations = yield* approveCheckout(
    ctx.destinations,
    command.action === "subscribe" || command.action === "purchase" ? command.input : {},
  );
  const { id, email, name, metadata } = yield* identifyCustomer(ctx, request, command);
  const profile = yield* decodeUpsert({ id, email, name, metadata });
  return { profile, destinations };
});

// @lat: [[billingApi#Customer resolution]]
export const identifyCustomer = Effect.fnUntraced(function* (
  ctx: BillingContext,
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
  if (requestedId !== undefined && requestedId !== customer.id)
    return yield* Effect.fail(new SynzaError("FORBIDDEN"));
  return customer;
});
