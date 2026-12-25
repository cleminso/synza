/* Resolve new payments from Stripe, never from saved display observations. */
import { Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { CheckoutDestinations, PurchaseTerms } from "synza/provider";

import { customerMapping, createAndBind } from "#customer/provider.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read, validId } from "#setup/read.ts";

export type RouteFailure = Effect.Error<
  ReturnType<typeof paymentRoute | typeof paymentPreference | typeof createAndBind>
>;

// @lat: [[stripe#Payment route selection]]
export const paymentRoute = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  customer: SynzaCustomer,
  interaction: PurchaseTerms["interaction"],
  destinations: Option.Option<CheckoutDestinations>,
) {
  const association = yield* customerMapping(tx, ctx.tables, customer.id);
  if (Option.isSome(association) && interaction === "hosted" && Option.isSome(destinations))
    return {
      route: "hosted",
      providerCustomerId: association.value.providerCustomerId,
      ...destinations.value,
    } as const;
  return {
    resolve: Effect.gen(function* () {
      const owner = Option.isSome(association)
        ? association.value
        : yield* createAndBind(ctx, customer);
      const { providerCustomerId } = owner;
      if (interaction !== "hosted") {
        const { card: providerPaymentMethodId } = yield* paymentPreference(
          ctx.stripe,
          providerCustomerId,
        );
        if (providerPaymentMethodId)
          return { route: "direct", providerCustomerId, providerPaymentMethodId } as const;
      }
      if (interaction !== "unattended" && Option.isSome(destinations))
        return { route: "hosted", providerCustomerId, ...destinations.value } as const;
      return { route: "unavailable", providerCustomerId } as const;
    }),
  };
});

export const paymentPreference = Effect.fnUntraced(function* (
  stripe: Stripe,
  stripeCustomerId: string,
) {
  const customer = yield* read(stripeCustomerId, "read payment preference", () =>
    stripe.customers.retrieve(
      stripeCustomerId,
      { expand: ["invoice_settings.default_payment_method"] },
      options,
    ),
  );
  if (customer?.object !== "customer" || customer.deleted || customer.id !== stripeCustomerId)
    return yield* invalidResponse(stripeCustomerId, "customer");
  const method = customer.invoice_settings?.default_payment_method;
  if (method === null) return { default_source: customer.default_source, card: undefined };
  if (
    !method ||
    typeof method === "string" ||
    method.object !== "payment_method" ||
    !validId(method.id) ||
    !validId(method.type) ||
    id(method.customer) !== stripeCustomerId
  )
    return yield* invalidResponse(stripeCustomerId, "invoice_settings.default_payment_method");
  return {
    default_source: customer.default_source,
    card: method.type === "card" ? method.id : undefined,
  };
});
