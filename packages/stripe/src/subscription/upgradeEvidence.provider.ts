import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import {
  resourceId,
  amount,
  signedAmount,
  completeListEffect,
  instant,
} from "#internal/stripeResource.ts";

import type { VerifiedInvoice } from "./invoiceEvidence.storage.ts";

const unknownOutcome = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish qualifying upgrade invoice evidence.",
  });

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownOutcome();
}

// @lat: [[subscriptions#Immediate upgrade charges]]
// @lat: [[stripe#Payment coverage evidence]]
// The caller binds this invoice to the original update request. Stripe owns the
// paid outcome; applied terms and billing periods remain separate gates.
export const verifyUpgradeInvoice = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
  readonly invoiceId: string;
  readonly invoice?: Stripe.Invoice | undefined;
  readonly livemode: boolean;
  readonly operationId: string;
  readonly stripeCustomerId: string;
  readonly subscriptionId: string;
  readonly subscriptionItemId: string;
  readonly targetPriceId: string;
  readonly targetProductId: string;
  readonly currency: string;
  readonly prorationDate: number;
  readonly periodStartsAt: number;
  readonly periodEndsAt: number;
  readonly resetBillingPeriod: boolean;
  readonly now: Date;
}): Effect.fn.Return<
  | {
      readonly invoice: VerifiedInvoice;
      readonly periodStartsAt: number;
      readonly periodEndsAt: number;
    }
  | undefined,
  SynzaError
> {
  const { stripe, invoiceId, subscriptionId, subscriptionItemId, stripeCustomerId } = options;
  yield* Effect.try({
    try: () => {
      requireEvidence(
        Number.isFinite(options.now.getTime()) &&
          [
            invoiceId,
            subscriptionId,
            subscriptionItemId,
            stripeCustomerId,
            options.operationId,
            options.targetPriceId,
            options.targetProductId,
            options.currency,
          ].every((id) => id.length > 0) &&
          options.periodStartsAt <= options.prorationDate &&
          options.prorationDate < options.periodEndsAt,
      );
      instant(options.periodStartsAt);
      instant(options.periodEndsAt);
      instant(options.prorationDate);
    },
    catch: unknownOutcome,
  });
  const invoice =
    options.invoice ??
    (yield* Effect.tryPromise({
      try: () => stripe.invoices.retrieve(invoiceId, {}, stripeRequestOptions),
      catch: unknownOutcome,
    }));
  const paid = yield* Effect.try({
    try: () => {
      requireEvidence(
        invoice.id === invoiceId &&
          invoice.livemode === options.livemode &&
          resourceId(invoice.customer) === stripeCustomerId &&
          invoice.currency === options.currency &&
          invoice.parent?.type === "subscription_details" &&
          resourceId(invoice.parent.subscription_details?.subscription) === subscriptionId &&
          invoice.billing_reason === "subscription_update",
      );
      if (invoice.status === "open" || invoice.status === "draft") return false;
      requireEvidence(invoice.status === "paid");
      return true;
    },
    catch: unknownOutcome,
  });
  if (!paid) return undefined;
  const lines = yield* completeListEffect(() =>
    stripe.invoices.listLineItems(invoiceId, { limit: 100 }, stripeRequestOptions),
  ).pipe(Effect.mapError(unknownOutcome));
  return yield* Effect.try({
    try: () => {
      const targetLines = lines.filter((line) => {
        const parent = line.parent?.subscription_item_details;
        return (
          line.invoice === invoiceId &&
          line.livemode === invoice.livemode &&
          line.parent?.type === "subscription_item_details" &&
          parent?.subscription === subscriptionId &&
          parent.subscription_item === subscriptionItemId &&
          line.pricing?.type === "price_details" &&
          resourceId(line.pricing.price_details?.price) === options.targetPriceId &&
          line.pricing.price_details?.product === options.targetProductId
        );
      });
      requireEvidence(targetLines.length === 1);
      // Invalid currency, quantity, or period must not hide another target line.
      const target = targetLines[0]!;
      requireEvidence(
        target.currency === options.currency &&
          target.quantity === 1 &&
          (target.quantity_decimal == null ||
            target.quantity_decimal.toString().replace(/\.0+$/, "") === "1") &&
          target.parent?.subscription_item_details?.proration === !options.resetBillingPeriod,
      );
      instant(target.period.start);
      instant(target.period.end);
      if (options.resetBillingPeriod) {
        requireEvidence(
          target.period.start >= options.prorationDate &&
            target.period.start < options.periodEndsAt &&
            target.period.end > target.period.start,
        );
      } else {
        requireEvidence(
          target.period.start === options.prorationDate &&
            target.period.end === options.periodEndsAt,
        );
      }
      return {
        invoice: {
          invoiceId,
          number: invoice.number,
          description: invoice.description,
          hostedUrl: invoice.hosted_invoice_url ?? null,
          createdAt: new Date(instant(invoice.created)),
          periodStartAt: new Date(instant(invoice.period_start)),
          periodEndAt: new Date(instant(invoice.period_end)),
          status: "paid" as const,
          currency: invoice.currency,
          total: signedAmount(invoice.total),
          amountPaid: amount(invoice.amount_paid),
          amountRemaining: amount(invoice.amount_remaining),
        },
        periodStartsAt: options.resetBillingPeriod ? target.period.start : options.periodStartsAt,
        periodEndsAt: options.resetBillingPeriod ? target.period.end : options.periodEndsAt,
      };
    },
    catch: unknownOutcome,
  });
});
