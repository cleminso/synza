import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import type { PriceTerms } from "#catalog/terms.ts";
import type { InvoiceRevision } from "#invoices/projection.ts";
import { readInvoiceLines, readInvoiceResource } from "#invoices/provider.ts";
import { resourceId, instant } from "#provider/resources.ts";
import { operationMetadataKey, versionMetadataKey } from "#subscriptions/purchase.ts";
import type { AppliedTerms } from "#subscriptions/purchase.ts";

import { appliedItem, verifyPrice } from "./appliedTerms.ts";

export type VerifiedSubscriptionEvidence = {
  readonly subscriptionItemId: string;
  readonly periodStartsAt: string;
  readonly periodEndsAt: string;
  readonly verifiedAt: string;
  readonly appliedTerms: AppliedTerms | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly subscriptionScheduleId: string | null;
  readonly status: Stripe.Subscription.Status;
  readonly invoice: Stripe.Invoice;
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

export type SubscriptionEvidenceOptions = {
  readonly subscription: Stripe.Subscription;
  readonly items: readonly Stripe.SubscriptionItem[];
  readonly price: Stripe.Price;
  readonly taxTreatment: PriceTerms["taxTreatment"];
  readonly invoice: Stripe.Invoice | null;
  readonly lines: readonly Stripe.InvoiceLineItem[];
  readonly invoiceRevision: InvoiceRevision;
  readonly intent:
    | {
        readonly kind: "checkout";
        readonly session: Stripe.Checkout.Session;
        readonly invoiceId?: string | undefined;
      }
    | {
        readonly kind: "directInitial";
        readonly subscriptionId: string;
        readonly livemode: boolean;
        readonly invoiceId?: string | undefined;
      }
    | {
        readonly kind: "coverage";
        readonly subscriptionId: string;
        readonly invoiceId: string;
        readonly subscriptionItemId: string;
        readonly livemode: boolean;
        /** Only the bound scheduled-activation reader supplies this native identity. */
        readonly boundScheduleId?: string | undefined;
        /** Scheduled activation also verifies the already observed applied-item period. */
        readonly expectedPeriod?:
          | { readonly startsAt: number; readonly endsAt: number }
          | undefined;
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
  readonly priceId: string;
  readonly terms: PriceTerms;
  readonly now: Date;
};

export type SubscriptionEvidenceIdentityOptions = Pick<
  SubscriptionEvidenceOptions,
  "intent" | "terms" | "operationId" | "planVersionId" | "stripeCustomerId"
>;

export function verifySubscriptionIdentity(options: SubscriptionEvidenceIdentityOptions) {
  const { intent, terms, operationId, planVersionId, stripeCustomerId } = options;
  if (intent.kind === "checkout") {
    const session = intent.session;
    requireEvidence(
      session.id.length > 0 &&
        typeof session.livemode === "boolean" &&
        resourceId(session.customer) === stripeCustomerId &&
        session.mode === "subscription" &&
        matchesOperation(session.metadata, operationId, planVersionId) &&
        session.currency === terms.currency,
    );
    const subscriptionId = resourceId(session.subscription);
    // Expiration does not establish failure of a previously observed payment.
    if ((session.status === "open" || session.status === "expired") && !subscriptionId) return;
    requireEvidence(session.status === "complete" && subscriptionId);
    return { subscriptionId, livemode: session.livemode };
  }
  if (intent.kind === "directInitial") {
    if (
      !intent.subscriptionId ||
      typeof intent.livemode !== "boolean" ||
      (intent.invoiceId !== undefined && !intent.invoiceId)
    )
      throw unknownOutcome();
    return { subscriptionId: intent.subscriptionId, livemode: intent.livemode };
  }
  requireEvidence(
    intent.subscriptionId.length > 0 &&
      intent.invoiceId.length > 0 &&
      intent.subscriptionItemId.length > 0 &&
      typeof intent.livemode === "boolean",
  );
  return { subscriptionId: intent.subscriptionId, livemode: intent.livemode };
}

export const readSettlementInvoice = Effect.fnUntraced(function* (
  stripe: Stripe,
  invoiceId: string,
): Effect.fn.Return<{ invoice: Stripe.Invoice; lines: Stripe.InvoiceLineItem[] }, SynzaError> {
  const invoice = yield* readInvoiceResource(stripe, invoiceId);
  // Unpaid invoices need no service-line proof. Their owned status remains a
  // separate pure decision; never infer settlement from line completeness.
  if (invoice.status !== "paid") return { invoice, lines: [] };
  const lines = yield* readInvoiceLines(stripe, invoiceId, invoice);
  return { invoice, lines };
});

// The service line binds Stripe's paid outcome to the intended terms and period.
// No mutable current Subscription data can substitute its original service line.
function verifyInvoiceObligation(options: {
  readonly invoice: Stripe.Invoice;
  readonly line: Stripe.InvoiceLineItem;
  readonly terms: PriceTerms;
  readonly priceId: string;
  readonly subscriptionId: string;
  readonly livemode: boolean;
  readonly subscriptionItemId: string;
  readonly expectedPeriod?: { readonly startsAt: number; readonly endsAt: number } | undefined;
}) {
  const { invoice, line, terms, subscriptionId, livemode, expectedPeriod } = options;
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
      lineParent.subscription_item === options.subscriptionItemId &&
      lineParent.proration === false &&
      (expectedPeriod === undefined ||
        (line.period.start === expectedPeriod.startsAt &&
          line.period.end === expectedPeriod.endsAt)) &&
      line.pricing?.type === "price_details" &&
      resourceId(line.pricing.price_details?.price) === options.priceId &&
      line.pricing.price_details?.product === terms.productId,
  );
  const periodStartsAt = instant(line.period.start);
  const periodEndsAt = instant(line.period.end);
  requireEvidence(line.period.start < line.period.end);
  return { periodStartsAt, periodEndsAt };
}

function verifySubscriptionCoverage(options: SubscriptionEvidenceOptions) {
  const { subscription, terms, operationId, planVersionId, stripeCustomerId } = options;
  const { intent } = options;
  requireEvidence(
    Number.isFinite(options.now.getTime()) &&
      terms.amountMinor > 0n &&
      operationId.length > 0 &&
      planVersionId.length > 0,
  );
  const identity = verifySubscriptionIdentity(options);
  if (!identity) return undefined;
  const { subscriptionId, livemode } = identity;
  requireEvidence(
    subscription.id === subscriptionId &&
      subscription.livemode === livemode &&
      resourceId(subscription.customer) === stripeCustomerId &&
      subscription.currency === terms.currency &&
      (intent.kind === "coverage" || subscription.collection_method === "charge_automatically") &&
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
  let subscriptionItemId: string;
  let expectedPeriod: { readonly startsAt: number; readonly endsAt: number } | undefined;
  if (intent.kind !== "coverage") {
    const currentItem = appliedItem(
      subscription,
      options.items,
      options.priceId,
      terms,
      options.taxTreatment,
    );
    if (!currentItem) return undefined;
    subscriptionItemId = currentItem.id;
    expectedPeriod = {
      startsAt: currentItem.current_period_start,
      endsAt: currentItem.current_period_end,
    };
  } else {
    const { price } = options;
    verifyPrice(price, options.priceId, terms, options.taxTreatment);
    requireEvidence(price.livemode === livemode);
    subscriptionItemId = intent.subscriptionItemId;
    expectedPeriod = intent.expectedPeriod;
  }
  const now = options.now.getTime();
  if (expectedPeriod !== undefined) {
    instant(expectedPeriod.startsAt);
    instant(expectedPeriod.endsAt);
    requireEvidence(expectedPeriod.startsAt < expectedPeriod.endsAt);
    if (
      intent.kind !== "coverage" &&
      (now < expectedPeriod.startsAt * 1000 || now >= expectedPeriod.endsAt * 1000)
    )
      return undefined;
  }
  const invoiceId =
    intent.kind === "coverage"
      ? intent.invoiceId
      : (intent.invoiceId ?? resourceId(subscription.latest_invoice));
  if (!invoiceId) return undefined;
  return {
    subscription,
    subscriptionId,
    livemode,
    subscriptionItemId,
    expectedPeriod,
    invoiceId,
  };
}

type SubscriptionCoverage = NonNullable<ReturnType<typeof verifySubscriptionCoverage>>;

function verifySubscriptionInvoice(
  options: SubscriptionEvidenceOptions,
  coverage: SubscriptionCoverage,
  invoiceRevision: InvoiceRevision,
): VerifiedSubscriptionEvidence | undefined {
  const { terms, operationId, planVersionId, stripeCustomerId, intent } = options;
  const { subscription, subscriptionId, livemode, subscriptionItemId, expectedPeriod, invoiceId } =
    coverage;
  const { invoice, lines } = options;
  requireEvidence(invoice !== null);
  const parent = invoice.parent?.subscription_details;
  requireEvidence(
    invoice.id === invoiceId &&
      invoice.livemode === livemode &&
      resourceId(invoice.customer) === stripeCustomerId &&
      invoice.currency === terms.currency &&
      invoice.parent?.type === "subscription_details" &&
      resourceId(parent?.subscription) === subscriptionId &&
      ((intent.kind === "coverage" &&
        intent.boundScheduleId &&
        invoice.billing_reason === "subscription_cycle") ||
        matchesOperation(
          parent?.metadata ?? null,
          intent.kind === "coverage"
            ? (intent.invoiceCorrelation?.operationId ?? operationId)
            : operationId,
          intent.kind === "coverage"
            ? (intent.invoiceCorrelation?.planVersionId ?? planVersionId)
            : planVersionId,
        )) &&
      (!(intent.kind === "coverage" && intent.invoiceCorrelation) ||
        invoice.billing_reason === "subscription_cycle") &&
      (invoice.billing_reason === "subscription_create" ||
        invoice.billing_reason === "subscription_cycle"),
  );
  if (invoice.status === "draft" || invoice.status === "open") return undefined;
  requireEvidence(invoice.status === "paid" && invoiceRevision !== undefined);
  const lineIds = new Set<string>();
  for (const line of lines) {
    requireEvidence(typeof line.id === "string" && line.id.length > 0 && !lineIds.has(line.id));
    lineIds.add(line.id);
  }
  const targetLines = lines.filter(
    (line) =>
      line.parent?.type === "subscription_item_details" &&
      line.parent.subscription_item_details?.subscription === subscriptionId &&
      line.parent.subscription_item_details?.subscription_item === subscriptionItemId &&
      line.parent.subscription_item_details.proration === false &&
      line.pricing?.type === "price_details" &&
      resourceId(line.pricing.price_details?.price) === options.priceId,
  );
  requireEvidence(targetLines.length === 1);
  const { periodStartsAt, periodEndsAt } = verifyInvoiceObligation({
    invoice,
    line: targetLines[0]!,
    terms,
    subscriptionItemId,
    expectedPeriod,
    subscriptionId,
    livemode,
    priceId: options.priceId,
  });
  requireEvidence(typeof subscription.cancel_at_period_end === "boolean");
  const subscriptionScheduleId = resourceId(subscription.schedule) ?? null;
  const verifiedAt = options.now.toISOString();
  return {
    verifiedAt,
    invoiceRevision,
    subscriptionItemId,
    periodStartsAt,
    periodEndsAt,
    appliedTerms:
      intent.kind !== "coverage" ? { subscriptionItemId, priceId: options.priceId } : null,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    subscriptionScheduleId,
    status: subscription.status,
    invoice,
  };
}

// @lat: [[stripe#Payment coverage evidence]]
// @lat: [[subscriptions#Qualifying settlement]]
// The caller binds the original operation and assignment before provider reads.
// A historical paid outcome does not prove current applied terms or accept local access.
export function verifySubscriptionEvidence(
  options: SubscriptionEvidenceOptions,
): VerifiedSubscriptionEvidence | undefined {
  // Malformed provider objects and invalid amounts remain typed evidence
  // failures at each step; never expose SDK bodies.
  const coverage = verifySubscriptionCoverage(options);
  if (!coverage) return undefined;
  // The caller captures this revision before acquiring the invoice observation.
  return verifySubscriptionInvoice(options, coverage, options.invoiceRevision);
}
