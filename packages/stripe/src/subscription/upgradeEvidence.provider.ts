import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import {
  resourceId,
  amount,
  completeListEffect,
  instant,
  signedAmount,
} from "#internal/stripeResource.ts";
import { verifyInvoiceSettlement } from "#invoice/settlement.provider.ts";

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
// The caller binds this exact invoice to the original update request and checks
// source settlement before cleanup. Applied terms and anchor remain a separate gate.
// Parent metadata can retain a different operation; do not require it to match again.
export const verifyUpgradeInvoice = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
  readonly invoiceId: string;
  readonly operationId: string;
  readonly stripeCustomerId: string;
  readonly subscriptionId: string;
  readonly subscriptionItemId: string;
  readonly sourceOperationId: string;
  readonly sourceAssignmentId: string;
  readonly sourceInvoiceId: string;
  readonly sourcePriceId: string;
  readonly sourceProductId: string;
  readonly sourceAmountMinor: bigint;
  readonly targetPriceId: string;
  readonly targetProductId: string;
  readonly targetAmountMinor: bigint;
  readonly currency: string;
  readonly taxTreatment: "inclusive" | "exclusive";
  readonly prorationDate: number;
  readonly periodStartsAt: number;
  readonly periodEndsAt: number;
  readonly now: Date;
  readonly authorizedDiscountIds: readonly string[];
}): Effect.fn.Return<VerifiedInvoice | undefined, SynzaError> {
  const { stripe, invoiceId, subscriptionId, subscriptionItemId, stripeCustomerId } = options;
  const requestOptions = stripeRequestOptions;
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
            options.sourceOperationId,
            options.sourceAssignmentId,
            options.sourceInvoiceId,
            options.sourcePriceId,
            options.targetPriceId,
            options.sourceProductId,
            options.targetProductId,
            options.currency,
          ].every((id) => id.length > 0) &&
          options.sourceInvoiceId !== invoiceId &&
          options.sourcePriceId !== options.targetPriceId &&
          options.sourceAmountMinor > 0n &&
          options.targetAmountMinor > options.sourceAmountMinor &&
          options.periodStartsAt <= options.prorationDate &&
          options.prorationDate < options.periodEndsAt,
      );
      instant(options.periodStartsAt);
      instant(options.periodEndsAt);
      instant(options.prorationDate);
    },
    catch: unknownOutcome,
  });
  const invoice = yield* Effect.tryPromise({
    try: () =>
      stripe.invoices.retrieve(
        invoiceId,
        { expand: ["amount_paid_off_stripe", "discounts"] },
        requestOptions,
      ),
    catch: unknownOutcome,
  });
  const total = yield* Effect.try({
    try: () => {
      requireEvidence(
        invoice.id === invoiceId &&
          typeof invoice.livemode === "boolean" &&
          resourceId(invoice.customer) === stripeCustomerId &&
          invoice.currency === options.currency &&
          invoice.parent?.type === "subscription_details" &&
          resourceId(invoice.parent.subscription_details?.subscription) === subscriptionId &&
          invoice.billing_reason === "subscription_update",
      );
      if (invoice.status === "open" || invoice.status === "draft") return undefined;
      requireEvidence(
        invoice.status === "paid" &&
          invoice.status_transitions.finalized_at !== null &&
          amount(invoice.amount_remaining) === 0n &&
          amount(invoice.amount_paid_off_stripe) === 0n &&
          amount(invoice.amount_overpaid) === 0n &&
          amount(invoice.amount_shipping) === 0n &&
          invoice.shipping_cost === null &&
          invoice.from_invoice === null &&
          invoice.latest_revision === null &&
          (!invoice.automatic_tax.enabled || invoice.automatic_tax.status === "complete"),
      );
      instant(invoice.status_transitions.finalized_at!);
      return amount(invoice.total);
    },
    catch: unknownOutcome,
  });
  if (total === undefined) return undefined;
  const lines = yield* completeListEffect(() =>
    stripe.invoices.listLineItems(
      invoiceId,
      { limit: 100, expand: ["data.discounts"] },
      requestOptions,
    ),
  ).pipe(Effect.mapError(unknownOutcome));
  const { credit, gross, lineTax, exclusiveTax, lineDiscounts, discounts, credited } =
    yield* Effect.try({
      try: () => {
        requireEvidence(lines.length === 2);
        let debit: Stripe.InvoiceLineItem | undefined;
        let credit: Stripe.InvoiceLineItem | undefined;
        let gross = 0n;
        let lineTax = 0n;
        let exclusiveTax = 0n;
        const lineDiscounts = new Map<string, bigint>();
        const discounts = new Map<string, Stripe.Discount>();
        for (const discount of invoice.discounts) {
          requireEvidence(typeof discount !== "string" && !discount.deleted);
          discounts.set(discount.id, discount);
        }
        for (const line of lines) {
          const parent = line.parent?.subscription_item_details;
          requireEvidence(
            line.invoice === invoiceId &&
              line.livemode === invoice.livemode &&
              line.currency === options.currency &&
              line.quantity === 1 &&
              (line.quantity_decimal == null ||
                line.quantity_decimal.toString().replace(/\.0+$/, "") === "1") &&
              line.parent?.type === "subscription_item_details" &&
              parent?.subscription === subscriptionId &&
              parent.subscription_item === subscriptionItemId &&
              parent.proration === true &&
              line.period.start === options.prorationDate &&
              line.period.end === options.periodEndsAt &&
              line.pricing?.type === "price_details" &&
              (line.pretax_credit_amounts ?? []).every((value) => value.type === "discount"),
          );
          const value = signedAmount(line.amount);
          gross += value;
          if (value > 0n) {
            requireEvidence(
              !debit &&
                value <= options.targetAmountMinor &&
                resourceId(line.pricing.price_details?.price) === options.targetPriceId &&
                line.pricing.price_details?.product === options.targetProductId &&
                parent.proration_details?.credited_items == null,
            );
            debit = line;
          } else {
            requireEvidence(
              !credit &&
                value < 0n &&
                -value <= options.sourceAmountMinor &&
                resourceId(line.pricing.price_details?.price) === options.sourcePriceId &&
                line.pricing.price_details?.product === options.sourceProductId &&
                parent.proration_details?.credited_items?.invoice === options.sourceInvoiceId,
            );
            credit = line;
          }
          for (const discount of line.discounts) {
            requireEvidence(typeof discount !== "string" && !discount.deleted);
            discounts.set(discount.id, discount);
          }
          for (const applied of line.discount_amounts ?? []) {
            const id = resourceId(applied.discount);
            requireEvidence(id);
            lineDiscounts.set(id, (lineDiscounts.get(id) ?? 0n) + amount(applied.amount));
          }
          for (const tax of line.taxes ?? []) {
            requireEvidence(tax.tax_behavior === options.taxTreatment);
            const value = signedAmount(tax.amount);
            requireEvidence(line.amount > 0 ? value >= 0n : value <= 0n);
            lineTax += value;
            if (tax.tax_behavior === "exclusive") exclusiveTax += value;
          }
        }
        requireEvidence(
          debit &&
            credit &&
            gross >= 0n &&
            (invoice.total_pretax_credit_amounts ?? []).every((value) => value.type === "discount"),
        );
        // Native credit provenance, not a floating-point reconstruction of Stripe rounding.
        const credited =
          credit.parent!.subscription_item_details!.proration_details!.credited_items!;
        requireEvidence(credited.invoice_line_items.length === 1);
        return { credit, gross, lineTax, exclusiveTax, lineDiscounts, discounts, credited };
      },
      catch: unknownOutcome,
    });
  const source = yield* Effect.tryPromise({
    try: () => stripe.invoices.retrieve(options.sourceInvoiceId, {}, requestOptions),
    catch: unknownOutcome,
  });
  yield* Effect.try({
    try: () => {
      requireEvidence(
        source.id === options.sourceInvoiceId &&
          source.status === "paid" &&
          source.livemode === invoice.livemode &&
          source.currency === options.currency &&
          resourceId(source.customer) === stripeCustomerId &&
          source.parent?.type === "subscription_details" &&
          resourceId(source.parent.subscription_details?.subscription) === subscriptionId,
      );
    },
    catch: unknownOutcome,
  });
  const sourceLines = yield* completeListEffect(() =>
    stripe.invoices.listLineItems(options.sourceInvoiceId, { limit: 100 }, requestOptions),
  ).pipe(Effect.mapError(unknownOutcome));
  const { discountAmount, creditedProrationAmount } = yield* Effect.try({
    try: () => {
      const original = sourceLines.find((line) => line.id === credited.invoice_line_items[0]);
      const originalParent = original?.parent?.subscription_item_details;
      requireEvidence(
        original &&
          original.invoice === options.sourceInvoiceId &&
          original.livemode === invoice.livemode &&
          original.currency === options.currency &&
          original.parent?.type === "subscription_item_details" &&
          originalParent?.subscription === subscriptionId &&
          originalParent.subscription_item === subscriptionItemId &&
          original.period.end === options.periodEndsAt &&
          (originalParent.proration === false
            ? original.period.start === options.periodStartsAt
            : originalParent.proration === true &&
              original.period.start >= options.periodStartsAt &&
              original.period.start <= options.prorationDate) &&
          original.quantity === 1 &&
          original.pricing?.type === "price_details" &&
          resourceId(original.pricing.price_details?.price) === options.sourcePriceId &&
          original.pricing.price_details?.product === options.sourceProductId &&
          original.amount > 0 &&
          -signedAmount(credit.amount) <= amount(original.amount),
      );
      let discountAmount = 0n;
      const discountIds = new Set<string>();
      for (const applied of invoice.total_discount_amounts ?? []) {
        const id = resourceId(applied.discount);
        requireEvidence(id && !discountIds.has(id));
        discountIds.add(id);
        const discount =
          typeof applied.discount === "string" ? discounts.get(id) : applied.discount;
        requireEvidence(
          discount &&
            !discount.deleted &&
            discount.source.type === "coupon" &&
            resourceId(discount.customer) === stripeCustomerId &&
            (discount.invoice === null || discount.invoice === invoiceId) &&
            (discount.subscription === null || discount.subscription === subscriptionId) &&
            (discount.subscription_item === null ||
              discount.subscription_item === subscriptionItemId),
        );
        const couponId = resourceId(discount.source.coupon);
        const promotionId = resourceId(discount.promotion_code);
        requireEvidence(
          (couponId && options.authorizedDiscountIds.includes(couponId)) ||
            (promotionId && options.authorizedDiscountIds.includes(promotionId)),
        );
        const value = amount(applied.amount);
        requireEvidence(value === (lineDiscounts.get(id) ?? 0n));
        discountAmount += value;
      }
      requireEvidence(
        [...lineDiscounts.keys()].every((id) => discountIds.has(id)) && discountAmount <= gross,
      );
      let invoiceTax = 0n;
      for (const tax of invoice.total_taxes ?? []) {
        requireEvidence(tax.tax_behavior === options.taxTreatment);
        invoiceTax += signedAmount(tax.amount);
      }
      requireEvidence(lineTax === invoiceTax && total === gross - discountAmount + exclusiveTax);
      return { discountAmount, creditedProrationAmount: -signedAmount(credit.amount) };
    },
    catch: unknownOutcome,
  });
  const paymentSummaries = yield* verifyInvoiceSettlement({
    stripe,
    invoice,
    stripeCustomerId,
    currency: options.currency,
    livemode: invoice.livemode,
    total,
    discountAmount,
    creditedProrationAmount,
  }).pipe(Effect.mapError(unknownOutcome));
  return yield* Effect.try({
    try: () => {
      const creditLineId = credit.id;
      return {
        invoiceId,
        number: invoice.number,
        description: invoice.description,
        hostedUrl: invoice.hosted_invoice_url ?? null,
        createdAt: new Date(instant(invoice.created)),
        periodStartAt: new Date(instant(invoice.period_start)),
        periodEndAt: new Date(instant(invoice.period_end)),
        status: "paid" as const,
        currency: invoice.currency,
        total,
        amountPaid: amount(invoice.amount_paid),
        amountRemaining: amount(invoice.amount_remaining),
        paymentSummaries,
        lineEvidence: lines.map((line) => ({
          lineId: line.id,
          operationId: line.id === creditLineId ? options.sourceOperationId : options.operationId,
          assignmentId: line.id === creditLineId ? options.sourceAssignmentId : null,
          subscriptionId,
          subscriptionItemId,
          priceId: line.id === creditLineId ? options.sourcePriceId : options.targetPriceId,
          periodStartsAt: instant(line.period.start),
          periodEndsAt: instant(line.period.end),
          proration: true,
        })),
        syncedAt: new Date(options.now),
      };
    },
    catch: () => unknownOutcome(),
  });
});
