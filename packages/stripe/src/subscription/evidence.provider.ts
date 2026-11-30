import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import type { PriceTerms } from "#catalog/stripePriceTerms.provider.ts";
import { operationMetadataKey, versionMetadataKey } from "#checkout/purchase.storage.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId, amount, instant, completeListEffect } from "#internal/stripeResource.ts";
import type { InvoiceRevision } from "#invoice/projection.storage.ts";
import { verifyInvoiceSettlement } from "#invoice/settlement.provider.ts";
import type { AppliedTerms } from "#jazz/stripe.payloads.ts";

import type { VerifiedInvoice } from "./invoiceEvidence.storage.ts";
import { appliedItem, verifyPrice } from "./terms.provider.ts";

export type VerifiedSubscriptionEvidence = {
  readonly subscriptionItemId: string;
  readonly periodStartsAt: string;
  readonly periodEndsAt: string;
  readonly verifiedAt: string;
  readonly appliedTerms: AppliedTerms | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly subscriptionScheduleId: string | null;
  readonly status: Stripe.Subscription.Status;
  readonly invoice: VerifiedInvoice;
  readonly invoiceRevision: InvoiceRevision;
};

const unknownOutcome = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish qualifying subscription activation evidence.",
  });

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownOutcome();
}

function matchesOperation(
  metadata: Stripe.Metadata | null,
  operationId: string,
  planVersionId: string,
) {
  return (
    metadata?.[operationMetadataKey] === operationId &&
    metadata[versionMetadataKey] === planVersionId
  );
}

type SubscriptionEvidenceOptions = {
  readonly stripe: Stripe;
  readonly intent:
    | { readonly kind: "checkout"; readonly session: Stripe.Checkout.Session }
    | {
        readonly kind: "coverage";
        readonly subscriptionId: string;
        readonly invoiceId: string;
        readonly subscriptionItemId: string;
        readonly assignmentId: string;
        readonly livemode: boolean;
        /** Exact service-period bounds from the intended coverage, in Stripe seconds. */
        readonly periodStartsAt: number;
        readonly periodEndsAt: number;
        /** Observed upgrade metadata, after its retained source owner is resolved. */
        readonly invoiceCorrelation?:
          | {
              readonly operationId: string;
              readonly planVersionId: string;
            }
          | undefined;
      };
  readonly operationId: string;
  readonly planVersionId: string;
  readonly stripeCustomerId: string;
  readonly productId: string;
  readonly priceId: string;
  readonly terms: PriceTerms;
  readonly now: Date;
  readonly authorizedDiscountIds: readonly string[];
  readonly beforeInvoiceRead?:
    | ((invoiceId: string) => Effect.Effect<InvoiceRevision, SynzaError>)
    | undefined;
};

const readSubscriptionIdentity = Effect.fnUntraced(function* (
  options: SubscriptionEvidenceOptions,
) {
  const { stripe, intent, terms, operationId, planVersionId, stripeCustomerId } = options;
  if (intent.kind === "checkout") {
    const session = yield* Effect.tryPromise({
      try: () => stripe.checkout.sessions.retrieve(intent.session.id, {}, stripeRequestOptions),
      catch: unknownOutcome,
    });
    return yield* Effect.try({
      try: () => {
        requireEvidence(
          session.id === intent.session.id &&
            typeof session.livemode === "boolean" &&
            session.livemode === intent.session.livemode &&
            resourceId(session.customer) === stripeCustomerId &&
            session.mode === "subscription" &&
            matchesOperation(session.metadata, operationId, planVersionId) &&
            session.currency === terms.currency,
        );
        const subscriptionId = resourceId(session.subscription);
        requireEvidence(
          intent.session.subscription == null ||
            resourceId(intent.session.subscription) === subscriptionId,
        );
        // Expiration does not establish failure of a previously observed payment.
        if ((session.status === "open" || session.status === "expired") && !subscriptionId) return;
        requireEvidence(session.status === "complete" && subscriptionId);
        return { subscriptionId, livemode: session.livemode };
      },
      catch: unknownOutcome,
    });
  }
  return yield* Effect.try({
    try: () => {
      requireEvidence(
        intent.subscriptionId.length > 0 &&
          intent.invoiceId.length > 0 &&
          intent.subscriptionItemId.length > 0 &&
          typeof intent.livemode === "boolean",
      );
      requireEvidence(
        intent.assignmentId.length > 0 && intent.periodStartsAt < intent.periodEndsAt,
      );
      instant(intent.periodStartsAt);
      instant(intent.periodEndsAt);
      return { subscriptionId: intent.subscriptionId, livemode: intent.livemode };
    },
    catch: unknownOutcome,
  });
});

// Supplied invoice facts establish the intended obligation before settlement.
// No mutable current Subscription data can substitute its original service line.
function verifyInvoiceObligation(options: {
  readonly invoice: Stripe.Invoice;
  readonly line: Stripe.InvoiceLineItem;
  readonly terms: PriceTerms;
  readonly priceId: string;
  readonly productId: string;
  readonly stripeCustomerId: string;
  readonly subscriptionId: string;
  readonly livemode: boolean;
  readonly item: {
    readonly id: string;
    readonly current_period_start: number;
    readonly current_period_end: number;
  };
  readonly authorizedDiscountIds: readonly string[];
}) {
  const { invoice, line, terms, item, subscriptionId, stripeCustomerId, livemode } = options;
  const lineParent = line.parent?.subscription_item_details;
  requireEvidence(
    line.invoice === invoice.id &&
      line.livemode === livemode &&
      line.currency === terms.currency &&
      line.quantity === 1 &&
      (line.quantity_decimal == null ||
        line.quantity_decimal.toString().replace(/\.0+$/, "") === "1") &&
      line.parent?.type === "subscription_item_details" &&
      lineParent?.subscription === subscriptionId &&
      lineParent.subscription_item === item.id &&
      lineParent.proration === false &&
      line.period.start === item.current_period_start &&
      line.period.end === item.current_period_end &&
      line.pricing?.type === "price_details" &&
      resourceId(line.pricing.price_details?.price) === options.priceId &&
      line.pricing.price_details?.product === options.productId &&
      line.pricing.unit_amount_decimal != null &&
      line.pricing.unit_amount_decimal.toString().replace(/\.0+$/, "") ===
        terms.amountMinor.toString() &&
      amount(line.amount) === terms.amountMinor,
  );
  // Grant credits have a different ledger. Do not infer their application from totals.
  requireEvidence(
    (line.pretax_credit_amounts ?? []).every((credit) => credit.type === "discount") &&
      (invoice.total_pretax_credit_amounts ?? []).every((credit) => credit.type === "discount"),
  );
  const discountObjects = new Map<string, Stripe.Discount>();
  for (const discount of [...invoice.discounts, ...line.discounts]) {
    requireEvidence(typeof discount !== "string" && !discount.deleted);
    discountObjects.set(discount.id, discount);
  }
  const discountTotals = new Map<string, bigint>();
  // Invoice totals aggregate line and invoice discounts; never add both views.
  for (const applied of invoice.total_discount_amounts ?? []) {
    const id = resourceId(applied.discount);
    requireEvidence(id && !discountTotals.has(id));
    const discount =
      typeof applied.discount === "string" ? discountObjects.get(id) : applied.discount;
    requireEvidence(
      discount &&
        !discount.deleted &&
        discount.source.type === "coupon" &&
        resourceId(discount.customer) === stripeCustomerId &&
        (discount.invoice === null || discount.invoice === invoice.id) &&
        (discount.subscription === null || discount.subscription === subscriptionId) &&
        (discount.subscription_item === null || discount.subscription_item === item.id),
    );
    const couponId = resourceId(discount.source.coupon);
    const promotionId = resourceId(discount.promotion_code);
    requireEvidence(
      (couponId && options.authorizedDiscountIds.includes(couponId)) ||
        (promotionId && options.authorizedDiscountIds.includes(promotionId)),
    );
    discountTotals.set(id, amount(applied.amount));
  }
  for (const applied of line.discount_amounts ?? []) {
    requireEvidence(
      amount(applied.amount) === discountTotals.get(resourceId(applied.discount) ?? ""),
    );
  }
  let discountAmount = 0n;
  for (const value of discountTotals.values()) discountAmount += value;
  requireEvidence(discountAmount <= terms.amountMinor);
  let exclusiveTax = 0n;
  let lineTax = 0n;
  for (const tax of line.taxes ?? []) {
    requireEvidence(tax.tax_behavior === terms.taxTreatment);
    lineTax += amount(tax.amount);
    if (tax.tax_behavior === "exclusive") exclusiveTax += amount(tax.amount);
  }
  let invoiceTax = 0n;
  for (const tax of invoice.total_taxes ?? []) {
    requireEvidence(tax.tax_behavior === terms.taxTreatment);
    invoiceTax += amount(tax.amount);
  }
  const total = amount(invoice.total);
  requireEvidence(
    lineTax === invoiceTax && total === terms.amountMinor - discountAmount + exclusiveTax,
  );
  return { total, discountAmount };
}

const readSubscriptionCoverage = Effect.fnUntraced(function* (
  options: SubscriptionEvidenceOptions,
) {
  const { stripe, terms, operationId, planVersionId, stripeCustomerId } = options;
  const { intent } = options;
  const requestOptions = stripeRequestOptions;
  yield* Effect.try({
    try: () =>
      requireEvidence(
        Number.isFinite(options.now.getTime()) &&
          terms.productId === options.productId &&
          terms.amountMinor > 0n &&
          operationId.length > 0 &&
          planVersionId.length > 0,
      ),
    catch: unknownOutcome,
  });
  const identity = yield* readSubscriptionIdentity(options);
  if (!identity) return undefined;
  const { subscriptionId, livemode } = identity;
  const subscription = yield* Effect.tryPromise({
    try: () => stripe.subscriptions.retrieve(subscriptionId, {}, requestOptions),
    catch: unknownOutcome,
  });
  yield* Effect.try({
    try: () =>
      requireEvidence(
        subscription.id === subscriptionId &&
          subscription.livemode === livemode &&
          resourceId(subscription.customer) === stripeCustomerId &&
          subscription.currency === terms.currency &&
          (intent.kind === "coverage" ||
            matchesOperation(subscription.metadata, operationId, planVersionId)) &&
          [
            "incomplete",
            "incomplete_expired",
            "trialing",
            "active",
            "past_due",
            "canceled",
            "unpaid",
            "paused",
          ].includes(subscription.status) &&
          subscription.pending_update !== undefined &&
          subscription.trial_start !== undefined &&
          subscription.trial_end !== undefined &&
          subscription.pause_collection !== undefined,
      ),
    catch: unknownOutcome,
  });
  // Existing-assignment coverage is established by the original invoice line,
  // not the mutable current item, latest invoice, or Subscription metadata.
  let item: {
    readonly id: string;
    readonly current_period_start: number;
    readonly current_period_end: number;
  };
  if (intent.kind !== "coverage") {
    const currentItem = yield* appliedItem(stripe, subscription, options.priceId, terms);
    if (!currentItem) return undefined;
    item = currentItem;
  } else {
    const price = yield* Effect.tryPromise({
      try: () => stripe.prices.retrieve(options.priceId, {}, requestOptions),
      catch: unknownOutcome,
    });
    yield* verifyPrice(stripe, price, options.priceId, terms);
    item = yield* Effect.try({
      try: () => {
        requireEvidence(price.livemode === livemode);
        return {
          id: intent.subscriptionItemId,
          current_period_start: intent.periodStartsAt,
          current_period_end: intent.periodEndsAt,
        };
      },
      catch: unknownOutcome,
    });
  }
  return yield* Effect.try({
    try: () => {
      const periodStartsAt = instant(item.current_period_start);
      const periodEndsAt = instant(item.current_period_end);
      requireEvidence(item.current_period_start < item.current_period_end);
      const now = options.now.getTime();
      if (
        intent.kind === "checkout" &&
        (now < item.current_period_start * 1000 || now >= item.current_period_end * 1000)
      )
        return undefined;
      const invoiceId =
        intent.kind !== "checkout" ? intent.invoiceId : resourceId(subscription.latest_invoice);
      if (!invoiceId) return undefined;
      return {
        subscription,
        subscriptionId,
        livemode,
        item,
        periodStartsAt,
        periodEndsAt,
        invoiceId,
      };
    },
    catch: unknownOutcome,
  });
});

type SubscriptionCoverage = NonNullable<
  Effect.Success<ReturnType<typeof readSubscriptionCoverage>>
>;

const verifySubscriptionInvoice = Effect.fnUntraced(function* (
  options: SubscriptionEvidenceOptions,
  coverage: SubscriptionCoverage,
  invoiceRevision: InvoiceRevision,
): Effect.fn.Return<VerifiedSubscriptionEvidence | undefined, SynzaError> {
  const { stripe, terms, operationId, planVersionId, stripeCustomerId, intent } = options;
  const { subscription, subscriptionId, livemode, item, periodStartsAt, periodEndsAt, invoiceId } =
    coverage;
  const requestOptions = stripeRequestOptions;
  const invoice = yield* Effect.tryPromise({
    try: () =>
      stripe.invoices.retrieve(
        invoiceId,
        { expand: ["amount_paid_off_stripe", "discounts"] },
        requestOptions,
      ),
    catch: unknownOutcome,
  });
  const settled = yield* Effect.try({
    try: () => {
      const parent = invoice.parent?.subscription_details;
      requireEvidence(
        invoice.id === invoiceId &&
          invoice.livemode === livemode &&
          resourceId(invoice.customer) === stripeCustomerId &&
          invoice.currency === terms.currency &&
          invoice.parent?.type === "subscription_details" &&
          resourceId(parent?.subscription) === subscriptionId &&
          matchesOperation(
            parent?.metadata ?? null,
            intent.kind === "coverage"
              ? (intent.invoiceCorrelation?.operationId ?? operationId)
              : operationId,
            intent.kind === "coverage"
              ? (intent.invoiceCorrelation?.planVersionId ?? planVersionId)
              : planVersionId,
          ) &&
          (!(intent.kind === "coverage" && intent.invoiceCorrelation) ||
            invoice.billing_reason === "subscription_cycle") &&
          (invoice.billing_reason === "subscription_create" ||
            invoice.billing_reason === "subscription_cycle"),
      );
      if (invoice.status === "draft" || invoice.status === "open") return false;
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
      return true;
    },
    catch: unknownOutcome,
  });
  if (!settled) return undefined;
  const lines = yield* completeListEffect(() =>
    stripe.invoices.listLineItems(
      invoiceId,
      { limit: 100, expand: ["data.discounts"] },
      requestOptions,
    ),
  );
  const { total, discountAmount, lineEvidence } = yield* Effect.try({
    try: () => {
      requireEvidence(lines.length === 1);
      const line = lines[0]!;
      const { total, discountAmount } = verifyInvoiceObligation({
        invoice,
        line,
        terms,
        item,
        subscriptionId,
        stripeCustomerId,
        livemode,
        priceId: options.priceId,
        productId: options.productId,
        authorizedDiscountIds: options.authorizedDiscountIds,
      });
      const lineEvidence: VerifiedInvoice["lineEvidence"] = [
        {
          lineId: line.id,
          operationId,
          assignmentId: intent.kind === "coverage" ? intent.assignmentId : null,
          subscriptionId,
          subscriptionItemId: item.id,
          priceId: options.priceId,
          periodStartsAt,
          periodEndsAt,
          proration: false,
        },
      ];
      return { total, discountAmount, lineEvidence };
    },
    catch: unknownOutcome,
  });
  const paymentSummaries = yield* verifyInvoiceSettlement({
    stripe,
    invoice,
    stripeCustomerId,
    currency: terms.currency,
    livemode,
    total,
    discountAmount,
  });
  return yield* Effect.try({
    try: () => {
      requireEvidence(typeof subscription.cancel_at_period_end === "boolean");
      const subscriptionScheduleId = resourceId(subscription.schedule) ?? null;
      const verifiedAt = options.now.toISOString();
      return {
        verifiedAt,
        invoiceRevision,
        subscriptionItemId: item.id,
        periodStartsAt,
        periodEndsAt,
        appliedTerms:
          intent.kind !== "coverage"
            ? { subscriptionItemId: item.id, priceId: options.priceId }
            : null,
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        subscriptionScheduleId,
        status: subscription.status,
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
          total,
          amountPaid: amount(invoice.amount_paid),
          amountRemaining: amount(invoice.amount_remaining),
          paymentSummaries,
          lineEvidence,
          syncedAt: new Date(verifiedAt),
        },
      };
    },
    catch: unknownOutcome,
  });
});

// @lat: [[stripe#Payment coverage evidence]]
// @lat: [[subscriptions#Qualifying settlement]]
// The caller binds the original operation and assignment before provider reads.
// Historical settlement does not prove current applied terms or accept local access.
export const verifySubscriptionEvidence = Effect.fnUntraced(function* (
  options: SubscriptionEvidenceOptions,
): Effect.fn.Return<VerifiedSubscriptionEvidence | undefined, SynzaError> {
  // Malformed provider objects and arithmetic failures remain typed evidence
  // failures at each step; never expose SDK bodies.
  const coverage = yield* readSubscriptionCoverage(options);
  if (!coverage) return undefined;
  // Read the acceptance revision in the caller's Effect context and interruption
  // scope, before fetching the invoice snapshot that it will fence.
  const invoiceRevision = options.beforeInvoiceRead
    ? yield* options.beforeInvoiceRead(coverage.invoiceId).pipe(Effect.mapError(unknownOutcome))
    : null;
  return yield* verifySubscriptionInvoice(options, coverage, invoiceRevision);
});
