/* Manage saved cards only for an existing Customer with an accepted provider association. */
import { Effect, Option, Schema } from "effect";

import { commands } from "#api/commands.ts";
import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations } from "#api/destinations.ts";
import { SynzaError } from "#api/error.ts";
import { defineEndpoint } from "#api/http.ts";
import { decode, defineOperation } from "#api/operation.ts";
import { requireSynzaCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

const customerId = Schema.NonEmptyString;
const destinations = { successUrl: Schema.String, cancelUrl: Schema.String };
const prepare = Schema.Struct({ customerId, ...destinations });
const prepareRequest = Schema.Struct({
  customerId: Schema.optionalKey(customerId),
  ...destinations,
});
export type AddPaymentMethodInput = typeof prepare.Type;
export type AddPaymentMethodRequest = typeof prepareRequest.Type;
export interface AddPaymentMethodResult {
  readonly url: string;
}

// @lat: [[customer#Prepare a payment method]]
export const addPaymentMethod = Object.assign(
  defineOperation(decode(prepare))(
    Effect.fn("addPaymentMethod")(function* (ctx: BillingContext, input: AddPaymentMethodInput) {
      const approved = yield* approveCheckout(ctx.destinations, input);
      return yield* openSetup(ctx, input, approved);
    }),
  ),
  defineEndpoint({
    command: commands.addPaymentMethod,
    input: decode(prepareRequest),
    execute: (ctx, input, { caller, destinations }) =>
      openSetup(ctx, input, destinations, caller.customer.id),
  }),
);

const openSetup = Effect.fnUntraced(function* (
  ctx: BillingContext,
  input: AddPaymentMethodInput,
  approved: Option.Option<CheckoutDestinations>,
  synzaCustomerId?: string,
) {
  if (Option.isNone(approved)) return yield* Effect.fail(new SynzaError("INVALID_INPUT"));
  const providerCustomerId = yield* linkedCustomer(ctx, input, synzaCustomerId);
  const url = yield* ctx.provider.customer.preparePaymentMethod(providerCustomerId, approved.value);
  return { url };
});

const paymentMethodId = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const selection = Schema.Struct({ customerId, paymentMethodId });
const selectionRequest = Schema.Struct({
  customerId: Schema.optionalKey(customerId),
  paymentMethodId,
});
export type SetDefaultPaymentMethodInput = typeof selection.Type;
export type SetDefaultPaymentMethodRequest = typeof selectionRequest.Type;
export interface SetDefaultPaymentMethodResult {
  readonly status: "accepted";
}

// @lat: [[customer#Set the Customer default payment method]]
export const setDefaultPaymentMethod = Object.assign(
  defineOperation(decode(selection))(selectDefault),
  defineEndpoint({
    command: commands.setDefaultPaymentMethod,
    input: decode(selectionRequest),
    execute: (ctx, input, { caller }) => selectDefault(ctx, input, caller.customer.id),
  }),
);

function selectDefault(
  ctx: BillingContext,
  input: SetDefaultPaymentMethodInput,
  synzaCustomerId?: string,
) {
  return Effect.gen(function* () {
    const providerCustomerId = yield* linkedCustomer(ctx, input, synzaCustomerId);
    yield* ctx.provider.customer.setDefaultPaymentMethod(providerCustomerId, input.paymentMethodId);
    return { status: "accepted" } as const;
  });
}

// @lat: [[customerLifecycle#Provider association]]
function linkedCustomer(
  ctx: BillingContext,
  { customerId }: AddPaymentMethodInput | SetDefaultPaymentMethodInput,
  synzaCustomerId?: string,
) {
  return billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      synzaCustomerId ??= yield* requireSynzaCustomerId(tx, ctx.tables, customerId);
      const link = yield* ctx.provider.customer.readAssociation(tx, synzaCustomerId);
      if (Option.isNone(link)) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
      return link.value.providerCustomerId;
    }),
  );
}
