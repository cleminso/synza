import { Effect, Option, Schema } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import type { SubscribeResult } from "synza/subscription";

import { resourceId } from "#provider/resources.ts";

const unavailableContinuation = (message: string) =>
  Effect.fail(new SynzaError({ code: "OUTCOME_UNKNOWN", message }));

export function checkoutPageUrl(value: string | null | undefined) {
  if (!value) return undefined;
  const parsed = Schema.decodeOption(Schema.URLFromString)(value);
  return Option.isSome(parsed) &&
    parsed.value.protocol === "https:" &&
    parsed.value.username === "" &&
    parsed.value.password === ""
    ? parsed.value.href
    : undefined;
}

export const invoiceContinuation = Effect.fnUntraced(function* (
  invoice: Stripe.Invoice | null,
  expected: {
    readonly invoiceId: string | undefined;
    readonly stripeCustomerId: string;
    readonly subscriptionId: string;
    readonly livemode: boolean;
  },
) {
  if (expected.invoiceId) {
    if (
      !invoice ||
      invoice.id !== expected.invoiceId ||
      invoice.livemode !== expected.livemode ||
      resourceId(invoice.customer) !== expected.stripeCustomerId ||
      resourceId(invoice.parent?.subscription_details?.subscription) !== expected.subscriptionId
    )
      return yield* unavailableContinuation(
        "The invoice continuation belongs to another purchase.",
      );
    if (invoice.status === "open" && invoice.amount_remaining > 0) {
      const hostedUrl = checkoutPageUrl(invoice.hosted_invoice_url);
      if (!hostedUrl || !Number.isSafeInteger(invoice.total))
        return yield* unavailableContinuation("The invoice has no usable payment continuation.");
      return {
        changed: false,
        result: {
          status: "interaction_required",
          paymentUrl: null,
          requiredAction: null,
          invoice: {
            currency: invoice.currency,
            hostedUrl,
            providerInvoiceId: invoice.id,
            status: invoice.status,
            totalAmount: invoice.total,
          },
        } satisfies SubscribeResult,
      };
    }
  }
  return {
    changed: false,
    result: { status: "pending", paymentUrl: null, requiredAction: null } satisfies SubscribeResult,
  };
});
