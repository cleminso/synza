import { Effect } from "effect";
import type Stripe from "stripe";

import type { SubscribeResult } from "synza/subscription";

import { checkoutPageUrl, uncertainCheckout, checkoutError } from "#checkout/purchase.storage.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";

export const invoiceContinuation = Effect.fnUntraced(function* (
  stripe: Stripe,
  invoiceId: string | undefined,
  expected: {
    readonly stripeCustomerId: string;
    readonly subscriptionId: string;
    readonly livemode: boolean;
  },
) {
  if (invoiceId) {
    const invoice = yield* Effect.tryPromise({
      try: () => stripe.invoices.retrieve(invoiceId, {}, stripeRequestOptions),
      catch: () => checkoutError("The invoice continuation is unavailable."),
    });
    if (
      invoice.id !== invoiceId ||
      invoice.livemode !== expected.livemode ||
      resourceId(invoice.customer) !== expected.stripeCustomerId ||
      resourceId(invoice.parent?.subscription_details?.subscription) !== expected.subscriptionId
    )
      return yield* uncertainCheckout("The invoice continuation belongs to another purchase.");
    if (invoice.status === "open" && invoice.amount_remaining > 0) {
      const hostedUrl = checkoutPageUrl(invoice.hosted_invoice_url);
      if (!hostedUrl || !Number.isSafeInteger(invoice.total))
        return yield* uncertainCheckout("The invoice has no usable payment continuation.");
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
