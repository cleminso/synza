import { Effect } from "effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import { resolveStripeTaxTreatment, type PriceTerms } from "../catalog/stripePriceTerms.ts";
import { catalogRequestOptions } from "../internal/stripeRequest.ts";
import {
  operationMetadataKey,
  resourceId,
  versionMetadataKey,
} from "./checkoutPurchase.storage.ts";
import type { AppliedTerms, PaymentSummary } from "../jazz/stripe.payloads.ts";
import type { VerifiedInvoice } from "./invoiceEvidence.storage.ts";
import type { InvoiceRevision } from "../invoice/invoiceProjection.storage.ts";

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

export function amount(value: number | null | undefined): bigint {
  requireEvidence(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return BigInt(value);
}

export function signedAmount(value: number): bigint {
  requireEvidence(Number.isSafeInteger(value));
  return BigInt(value);
}

export function instant(seconds: number): string {
  requireEvidence(Number.isSafeInteger(seconds) && seconds >= 0);
  const date = new Date(seconds * 1000);
  requireEvidence(Number.isFinite(date.getTime()));
  return date.toISOString();
}

export async function completeList<T extends { readonly id: string }>(list: AsyncIterable<T>) {
  const result: T[] = [];
  const ids = new Set<string>();
  // Native SDK iteration follows every page. Duplicate evidence is not additional coverage.
  for await (const value of list) {
    requireEvidence(typeof value.id === "string" && value.id.length > 0 && !ids.has(value.id));
    ids.add(value.id);
    result.push(value);
  }
  return result;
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

export async function verifyPrice(
  stripe: Stripe,
  price: Stripe.Price,
  priceId: string,
  terms: PriceTerms,
) {
  requireEvidence(
    price.tax_behavior === "inclusive" ||
      price.tax_behavior === "exclusive" ||
      price.tax_behavior === "unspecified" ||
      price.tax_behavior === null,
  );
  requireEvidence(
    price.id === priceId &&
      resourceId(price.product) === terms.productId &&
      !(typeof price.product === "object" && price.product.deleted === true) &&
      price.currency === terms.currency &&
      price.type === "recurring" &&
      price.billing_scheme === "per_unit" &&
      price.custom_unit_amount === null &&
      price.transform_quantity === null &&
      price.recurring?.interval === terms.interval &&
      price.recurring.interval_count === 1 &&
      price.recurring.usage_type === "licensed" &&
      price.recurring.meter == null &&
      price.recurring.trial_period_days == null &&
      amount(price.unit_amount) === terms.amountMinor &&
      (price.unit_amount_decimal == null ||
        price.unit_amount_decimal.toString().replace(/\.0+$/, "") === terms.amountMinor.toString()),
  );
  // Publication permits unspecified Prices only through the account default.
  // Resolve the same effective treatment; this does not enable tax collection.
  const treatment = await Effect.runPromise(
    resolveStripeTaxTreatment(
      stripe,
      terms.currency,
      price.tax_behavior === "inclusive"
        ? "inclusive"
        : price.tax_behavior === "exclusive"
          ? "exclusive"
          : undefined,
    ),
  );
  requireEvidence(treatment === terms.taxTreatment);
}

async function appliedItem(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  priceId: string,
  terms: PriceTerms,
) {
  requireEvidence(
    subscription.pending_update !== undefined &&
      subscription.trial_start !== undefined &&
      subscription.trial_end !== undefined &&
      subscription.pause_collection !== undefined,
  );
  if (
    subscription.status !== "active" ||
    subscription.pending_update !== null ||
    subscription.trial_start !== null ||
    subscription.trial_end !== null ||
    subscription.pause_collection !== null
  )
    return undefined;
  const items = await completeList(
    stripe.subscriptionItems.list(
      { subscription: subscription.id, limit: 100 },
      catalogRequestOptions,
    ),
  );
  requireEvidence(items.length === 1);
  const item = items[0]!;
  requireEvidence(item.subscription === subscription.id && item.quantity === 1);
  await verifyPrice(stripe, item.price, priceId, terms);
  requireEvidence(item.price.livemode === subscription.livemode);
  instant(item.current_period_start);
  instant(item.current_period_end);
  requireEvidence(item.current_period_start < item.current_period_end);
  return item;
}

// @lat: [[stripe#Payment coverage evidence]]
// Pending updates can settle before their terms apply. These facts intentionally
// contain no invoice settlement or local assignment acceptance.
export const verifyAppliedSubscriptionTerms = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
  readonly subscriptionId: string;
  readonly subscriptionItemId: string;
  readonly stripeCustomerId: string;
  readonly livemode: boolean;
  readonly operationId: string;
  readonly planVersionId: string;
  readonly priceId: string;
  readonly terms: PriceTerms;
  readonly billingCycleAnchor: number;
  readonly now: Date;
}): Effect.fn.Return<
  | {
      readonly appliedTerms: AppliedTerms;
      readonly periodStartsAt: string;
      readonly periodEndsAt: string;
      readonly cancelAtPeriodEnd: boolean;
      readonly subscriptionScheduleId: string | null;
      readonly status: "active";
    }
  | undefined,
  SynzaError
> {
  return yield* Effect.tryPromise({
    try: async () => {
      requireEvidence(
        Number.isFinite(options.now.getTime()) &&
          options.terms.amountMinor > 0n &&
          options.subscriptionId.length > 0 &&
          options.subscriptionItemId.length > 0 &&
          options.operationId.length > 0 &&
          options.planVersionId.length > 0 &&
          typeof options.livemode === "boolean",
      );
      instant(options.billingCycleAnchor);
      const subscription = await options.stripe.subscriptions.retrieve(
        options.subscriptionId,
        {},
        catalogRequestOptions,
      );
      requireEvidence(
        subscription.id === options.subscriptionId &&
          resourceId(subscription.customer) === options.stripeCustomerId &&
          subscription.currency === options.terms.currency &&
          subscription.livemode === options.livemode &&
          subscription.billing_cycle_anchor === options.billingCycleAnchor &&
          matchesOperation(subscription.metadata, options.operationId, options.planVersionId),
      );
      const item = await appliedItem(options.stripe, subscription, options.priceId, options.terms);
      if (!item) return undefined;
      requireEvidence(
        item.id === options.subscriptionItemId &&
          typeof subscription.cancel_at_period_end === "boolean",
      );
      return {
        appliedTerms: { subscriptionItemId: item.id, priceId: options.priceId },
        periodStartsAt: instant(item.current_period_start),
        periodEndsAt: instant(item.current_period_end),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        subscriptionScheduleId: resourceId(subscription.schedule) ?? null,
        status: "active" as const,
      };
    },
    catch: () => unknownOutcome(),
  });
});

function verifyCardReceipt(
  charge: Stripe.Charge,
  customerId: string,
  currency: string,
  livemode: boolean,
  allocation: bigint,
) {
  requireEvidence(
    charge.livemode === livemode &&
      resourceId(charge.customer) === customerId &&
      charge.currency === currency &&
      charge.status === "succeeded" &&
      charge.paid === true &&
      charge.captured === true &&
      charge.payment_method_details?.type === "card" &&
      charge.disputed === false &&
      charge.refunded === false &&
      amount(charge.amount_refunded) === 0n &&
      amount(charge.amount_captured) >= allocation,
  );
}

// Only settlement is shared. Callers retain their own invoice and line predicates.
export async function verifyInvoiceSettlement(options: {
  readonly stripe: Stripe;
  readonly invoice: Stripe.Invoice;
  readonly stripeCustomerId: string;
  readonly currency: string;
  readonly livemode: boolean;
  readonly total: bigint;
  readonly discountAmount: bigint;
  /** Already deducted from total; the caller verifies its native source provenance. */
  readonly creditedProrationAmount?: bigint | undefined;
}): Promise<PaymentSummary[]> {
  const { stripe, invoice, stripeCustomerId, currency, livemode, total, discountAmount } = options;
  const creditedProrationAmount = options.creditedProrationAmount ?? 0n;
  requireEvidence(creditedProrationAmount >= 0n);
  const invoiceId = invoice.id;
  const requestOptions = catalogRequestOptions;
  let appliedCredit = 0n;
  let balanceCredit = 0n;
  const balanceTransactions = await completeList(
    stripe.customers.listBalanceTransactions(stripeCustomerId, { limit: 100 }, requestOptions),
  );
  for (const transaction of balanceTransactions) {
    requireEvidence(
      resourceId(transaction.customer) === stripeCustomerId && transaction.livemode === livemode,
    );
    if (resourceId(transaction.invoice) !== invoiceId) continue;
    requireEvidence(transaction.currency === currency && transaction.type === "applied_to_invoice");
    balanceCredit += amount(transaction.amount);
  }
  // A positive starting balance is older debt, not this invoice's obligation.
  const startingBalance = signedAmount(invoice.starting_balance);
  requireEvidence(
    startingBalance <= 0n &&
      balanceCredit <= -startingBalance &&
      invoice.ending_balance !== null &&
      signedAmount(invoice.ending_balance) === startingBalance + balanceCredit,
  );
  appliedCredit += balanceCredit;
  const creditNotes = await completeList(
    stripe.creditNotes.list({ invoice: invoiceId, limit: 100 }, requestOptions),
  );
  let prePaymentCredit = 0n;
  for (const note of creditNotes) {
    requireEvidence(
      resourceId(note.invoice) === invoiceId &&
        resourceId(note.customer) === stripeCustomerId &&
        note.livemode === livemode &&
        note.currency === currency,
    );
    if (note.status === "void") continue;
    requireEvidence(
      note.status === "issued" &&
        amount(note.post_payment_amount) === 0n &&
        amount(note.out_of_band_amount ?? 0) === 0n &&
        note.refunds.length === 0 &&
        note.customer_balance_transaction === null,
    );
    const value = amount(note.pre_payment_amount);
    requireEvidence(value === amount(note.total));
    prePaymentCredit += value;
  }
  requireEvidence(
    prePaymentCredit === amount(invoice.pre_payment_credit_notes_amount) &&
      amount(invoice.post_payment_credit_notes_amount) === 0n,
  );
  appliedCredit += prePaymentCredit;
  const invoicePayments = await completeList(
    stripe.invoicePayments.list({ invoice: invoiceId, limit: 100 }, requestOptions),
  );
  let paid = 0n;
  const receiptIds = new Set<string>();
  const paymentSummaries: PaymentSummary[] = [];
  for (const payment of invoicePayments) {
    requireEvidence(
      resourceId(payment.invoice) === invoiceId &&
        payment.currency === currency &&
        payment.livemode === livemode,
    );
    requireEvidence(
      payment.status === "paid" || payment.status === "open" || payment.status === "canceled",
    );
    const paymentId = resourceId(
      payment.payment.type === "payment_intent"
        ? payment.payment.payment_intent
        : payment.payment.type === "charge"
          ? payment.payment.charge
          : payment.payment.payment_record,
    );
    requireEvidence(paymentId);
    paymentSummaries.push({
      invoicePaymentId: payment.id,
      paymentType: payment.payment.type,
      paymentId,
      status: payment.status === "paid" ? "paid" : payment.status === "open" ? "open" : "canceled",
      amountPaid: payment.amount_paid === null ? null : amount(payment.amount_paid).toString(),
    });
    if (payment.status === "open" || payment.status === "canceled") continue;
    const allocation = amount(payment.amount_paid);
    requireEvidence(allocation > 0n && allocation <= amount(payment.amount_requested));
    let paymentIntentId: string | undefined;
    let chargeId: string | undefined;
    if (payment.payment.type === "payment_intent") {
      paymentIntentId = resourceId(payment.payment.payment_intent);
      requireEvidence(paymentIntentId);
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {}, requestOptions);
      requireEvidence(
        intent.id === paymentIntentId &&
          intent.livemode === livemode &&
          resourceId(intent.customer) === stripeCustomerId &&
          intent.currency === currency &&
          intent.status === "succeeded" &&
          amount(intent.amount_received) >= allocation,
      );
      chargeId = resourceId(intent.latest_charge);
    } else {
      requireEvidence(payment.payment.type === "charge");
      chargeId = resourceId(payment.payment.charge);
    }
    requireEvidence(chargeId && !receiptIds.has(chargeId));
    const charge = await stripe.charges.retrieve(chargeId, {}, requestOptions);
    requireEvidence(
      charge.id === chargeId &&
        (paymentIntentId
          ? resourceId(charge.payment_intent) === paymentIntentId
          : charge.payment_intent === null),
    );
    verifyCardReceipt(charge, stripeCustomerId, currency, livemode, allocation);
    receiptIds.add(chargeId);
    paid += allocation;
  }
  requireEvidence(
    paid === amount(invoice.amount_paid) &&
      paid === amount(invoice.amount_due) &&
      paid + appliedCredit === total &&
      (paid > 0n || appliedCredit > 0n || discountAmount > 0n || creditedProrationAmount > 0n),
  );
  return paymentSummaries;
}

// @lat: [[stripe#Payment coverage evidence]]
// @lat: [[subscriptions#Qualifying settlement]]
// The caller binds the original operation and assignment before provider reads.
// Historical settlement does not prove current applied terms or accept local access.
export const verifySubscriptionEvidence = Effect.fnUntraced(function* (options: {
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
}): Effect.fn.Return<VerifiedSubscriptionEvidence | undefined, SynzaError> {
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  return yield* Effect.tryPromise({
    try: async (signal): Promise<VerifiedSubscriptionEvidence | undefined> => {
      const { stripe, terms, operationId, planVersionId, stripeCustomerId } = options;
      const { intent } = options;
      const requestOptions = catalogRequestOptions;
      requireEvidence(
        Number.isFinite(options.now.getTime()) &&
          terms.productId === options.productId &&
          terms.amountMinor > 0n &&
          operationId.length > 0 &&
          planVersionId.length > 0,
      );
      let subscriptionId: string;
      let livemode: boolean;
      if (intent.kind === "checkout") {
        const session = await stripe.checkout.sessions.retrieve(
          intent.session.id,
          {},
          requestOptions,
        );
        requireEvidence(
          session.id === intent.session.id &&
            typeof session.livemode === "boolean" &&
            session.livemode === intent.session.livemode &&
            resourceId(session.customer) === stripeCustomerId &&
            session.mode === "subscription" &&
            matchesOperation(session.metadata, operationId, planVersionId) &&
            session.currency === terms.currency,
        );
        const observedSubscriptionId = resourceId(session.subscription);
        requireEvidence(
          intent.session.subscription == null ||
            resourceId(intent.session.subscription) === observedSubscriptionId,
        );
        // Expiration does not establish failure of a previously observed payment.
        if ((session.status === "open" || session.status === "expired") && !observedSubscriptionId)
          return undefined;
        requireEvidence(session.status === "complete" && observedSubscriptionId);
        subscriptionId = observedSubscriptionId;
        livemode = session.livemode;
      } else {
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
        subscriptionId = intent.subscriptionId;
        livemode = intent.livemode;
      }
      const subscription = await stripe.subscriptions.retrieve(subscriptionId, {}, requestOptions);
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
      );
      // Existing-assignment coverage is established by the original invoice line,
      // not the mutable current item, latest invoice, or Subscription metadata.
      let item: {
        readonly id: string;
        readonly current_period_start: number;
        readonly current_period_end: number;
      };
      if (intent.kind !== "coverage") {
        const currentItem = await appliedItem(stripe, subscription, options.priceId, terms);
        if (!currentItem) return undefined;
        item = currentItem;
      } else {
        const price = await stripe.prices.retrieve(options.priceId, {}, requestOptions);
        await verifyPrice(stripe, price, options.priceId, terms);
        requireEvidence(price.livemode === livemode);
        item = {
          id: intent.subscriptionItemId,
          current_period_start: intent.periodStartsAt,
          current_period_end: intent.periodEndsAt,
        };
      }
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
      // Keep the nested revision read within verification's interruption boundary.
      const invoiceRevision = options.beforeInvoiceRead
        ? await runPromise(options.beforeInvoiceRead(invoiceId), { signal })
        : null;
      const invoice = await stripe.invoices.retrieve(
        invoiceId,
        { expand: ["amount_paid_off_stripe", "discounts"] },
        requestOptions,
      );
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
      if (invoice.status === "draft" || invoice.status === "open") return undefined;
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
      const lines = await completeList(
        stripe.invoices.listLineItems(
          invoiceId,
          { limit: 100, expand: ["data.discounts"] },
          requestOptions,
        ),
      );
      let discountAmount = 0n;
      const total = amount(invoice.total);
      requireEvidence(lines.length === 1);
      const line = lines[0]!;
      const lineParent = line.parent?.subscription_item_details;
      requireEvidence(
        line.invoice === invoiceId &&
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
            (discount.invoice === null || discount.invoice === invoiceId) &&
            (discount.subscription === null || discount.subscription === subscriptionId) &&
            (discount.subscription_item === null || discount.subscription_item === item.id),
        );
        const couponId = resourceId(discount.source.coupon);
        const promotionId = resourceId(discount.promotion_code);
        requireEvidence(
          (couponId && options.authorizedDiscountIds.includes(couponId)) ||
            (promotionId && options.authorizedDiscountIds.includes(promotionId)),
        );
        const appliedAmount = amount(applied.amount);
        discountTotals.set(id, appliedAmount);
      }
      for (const applied of line.discount_amounts ?? []) {
        requireEvidence(
          amount(applied.amount) === discountTotals.get(resourceId(applied.discount) ?? ""),
        );
      }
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
      requireEvidence(
        lineTax === invoiceTax && total === terms.amountMinor - discountAmount + exclusiveTax,
      );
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
      const paymentSummaries = await verifyInvoiceSettlement({
        stripe,
        invoice,
        stripeCustomerId,
        currency: terms.currency,
        livemode,
        total,
        discountAmount,
      });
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
          status: "paid",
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
    // Includes malformed provider objects and arithmetic failures; never expose SDK bodies.
    catch: () => unknownOutcome(),
  });
});
