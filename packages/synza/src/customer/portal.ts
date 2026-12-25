/* Open billing management for the authorized Customer without starting payment. */
import { Effect, Option, Schema } from "effect";

import { commands } from "#api/commands.ts";
import { approvePortal } from "#api/destinations.ts";
import { SynzaError } from "#api/error.ts";
import { defineEndpoint } from "#api/http.ts";
import { decode, defineOperation } from "#api/operation.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

import { MissingCustomer, readCustomerProfile } from "./read.ts";

const returnUrl = Schema.optional(Schema.String);
const portal = Schema.Struct({ customerId: Schema.NonEmptyString, returnUrl });
const request = Schema.Struct({ customerId: Schema.optionalKey(Schema.NonEmptyString), returnUrl });
export type CustomerPortalInput = typeof portal.Type;
export type CustomerPortalRequest = typeof request.Type;

// @lat: [[openCustomerPortal#Open a session]]
export const customerPortal = Object.assign(
  defineOperation(decode(portal))(
    Effect.fn("customerPortal")(function* (ctx: BillingContext, input: CustomerPortalInput) {
      const approved = yield* approvePortal(ctx.destinations, input.returnUrl);
      return yield* openPortal(ctx, input.customerId, approved);
    }),
  ),
  defineEndpoint({
    command: commands.customerPortal,
    input: decode(request),
    execute: (ctx, input, { caller, returnUrl }) =>
      returnUrl === undefined
        ? Effect.fail(new SynzaError("INTERNAL_ERROR"))
        : openPortal(ctx, input.customerId, returnUrl, caller.customer.id),
  }),
);

// @lat: [[customerLifecycle#Provider association]]
const openPortal = Effect.fnUntraced(function* (
  ctx: BillingContext,
  customerId: string,
  approved: string,
  expectedNativeId?: string,
) {
  const provider = ctx.provider.customer;
  let boundCustomerId = expectedNativeId;
  const { customer, link } = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readCustomerProfile(tx, ctx.tables, customerId);
      if (Option.isNone(current)) return yield* new MissingCustomer({ customerId });
      const customer = current.value;
      boundCustomerId ??= customer.id;
      if (customer.id !== boundCustomerId) return yield* Effect.fail(new SynzaError("CONFLICT"));
      const link = yield* provider.readAssociation(tx, customer.id);
      return { customer, link };
    }),
  );
  const owner = Option.isSome(link) ? link.value : yield* provider.associate(customer);
  const url = yield* provider.openPortal(owner.providerId, approved);
  return { url };
});
