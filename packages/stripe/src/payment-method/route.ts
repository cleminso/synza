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
  { db, tables, stripe }: StripeContext,
  customer: SynzaCustomer,
  interaction: PurchaseTerms["interaction"],
  destinations: Option.Option<CheckoutDestinations>,
) {
  const association = yield* customerMapping(tx, tables, customer.id);
  if (Option.isSome(association) && interaction === "hosted" && Option.isSome(destinations))
    return {
      route: "checkout",
      customerRef: association.value.providerId,
      ...destinations.value,
    } as const;
  return {
    prerequisite: Effect.gen(function* () {
      const owner = Option.isSome(association)
        ? association.value
        : yield* createAndBind(db, tables, stripe, customer);
      const customerRef = owner.providerId;
      if (interaction !== "hosted") {
        const { card: methodId } = yield* paymentPreference(stripe, customerRef);
        if (methodId) return { route: "direct", customerRef, methodId } as const;
      }
      if (interaction !== "unattended" && Option.isSome(destinations))
        return { route: "checkout", customerRef, ...destinations.value } as const;
      return { route: "unavailable", customerRef } as const;
    }),
  };
});

// @lat: [[stripe#Payment route selection]]
export const canStartDirect = Effect.fnUntraced(function* (stripe: Stripe, customerRef: string) {
  const preference = yield* paymentPreference(stripe, customerRef);
  // Only a configured fallback competes with implicit collection. Attached sources do not.
  if (preference.default_source === undefined)
    return yield* invalidResponse(customerRef, "default_source");
  return preference.default_source === null && preference.card !== undefined;
});

const paymentPreference = Effect.fnUntraced(function* (stripe: Stripe, customerRef: string) {
  const customer = yield* read(customerRef, "read payment preference", () =>
    stripe.customers.retrieve(
      customerRef,
      { expand: ["invoice_settings.default_payment_method"] },
      options,
    ),
  );
  if (customer?.object !== "customer" || customer.deleted || customer.id !== customerRef)
    return yield* invalidResponse(customerRef, "customer");
  const method = customer.invoice_settings?.default_payment_method;
  if (method === null) return { default_source: customer.default_source, card: undefined };
  if (
    !method ||
    typeof method === "string" ||
    method.object !== "payment_method" ||
    !validId(method.id) ||
    !validId(method.type) ||
    id(method.customer) !== customerRef
  )
    return yield* invalidResponse(customerRef, "invoice_settings.default_payment_method");
  return {
    default_source: customer.default_source,
    card: method.type === "card" ? method.id : undefined,
  };
});
