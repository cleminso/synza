/* Verify initial settlement independently of applied Direct Subscription terms. */
import { Data, Effect, Result, Schema } from "effect";
import type Stripe from "stripe";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import { id, invalidResponse, validId, validPage } from "#setup/read.ts";
import type { InvalidStripeResponse } from "#setup/read.ts";

import { findInitialInvoice, findSubscription, readInvoice, readSubscription } from "./requests.ts";

export interface StartBinding {
  readonly stripeCustomerId: string;
  readonly stripePriceId: string;
  readonly terms: {
    readonly subscriptionId: string;
    readonly currency: string;
    readonly interval: "month" | "year";
    readonly intervalCount: number;
  };
  readonly binding: {
    readonly paymentRoute: "direct" | "checkout";
    readonly stripeCheckoutSessionId: string | null;
    readonly stripeSubscriptionId: string | null;
    readonly stripeSubscriptionItemId: string | null;
    readonly stripeInvoiceId: string | null;
  };
}

// @lat: [[stripe#Verification by operation]]
export const verifyInitial = Effect.fnUntraced(function* (client: Stripe, original: StartBinding) {
  const { binding, terms, stripeCustomerId } = original;
  const stripeSubscriptionId =
    binding.stripeSubscriptionId ??
    (yield* findSubscription(client, stripeCustomerId, terms.subscriptionId));
  const subscription = yield* readSubscription(client, stripeSubscriptionId, {
    expand: ["latest_invoice"],
  });
  const { accessEndsAt, ...applied } = yield* Effect.fromResult(
    verifyAppliedTerms(original, subscription),
  );
  const invoice = yield* initialInvoice(client, original, subscription);
  yield* Effect.fromResult(verifyInitialInvoice(original, invoice, stripeSubscriptionId));
  return {
    invoice,
    accessEndsAt,
    links: { ...applied, stripeInvoiceId: invoice.id },
  };
});

export function verifyAppliedTerms(
  original: StartBinding,
  subscription: Stripe.Subscription,
): Result.Result<AppliedTerms, DirectMismatch | InvalidStripeResponse> {
  const { binding, terms, stripeCustomerId, stripePriceId } = original;
  const { subscriptionId, currency } = terms;
  const stripeSubscriptionId = subscription.id;
  const mismatch = (field: string) => Result.fail(new DirectMismatch({ subscriptionId, field }));
  const reference = subscription.metadata?.synza_subscription_id;
  if (
    id(subscription.customer) !== stripeCustomerId ||
    ((!binding.stripeSubscriptionId || reference != null) && reference !== subscriptionId)
  )
    return mismatch("Subscription owner or selection");
  if (!isStatus(subscription.status))
    return Result.fail(invalidResponse(stripeSubscriptionId, "status"));
  const status = subscription.status;
  if (!validPage(subscription.items)) return Result.fail(invalidResponse(subscription.id, "items"));
  if (subscription.items.has_more || subscription.items.data.length !== 1)
    return mismatch("item count");
  const [item] = subscription.items.data;
  if (
    item?.object !== "subscription_item" ||
    !validId(item.id) ||
    item.price?.object !== "price" ||
    !validId(item.price.id)
  )
    return Result.fail(invalidResponse(subscription.id, "subscription item"));
  if (
    subscription.currency !== currency ||
    subscription.collection_method !== "charge_automatically" ||
    item.subscription !== stripeSubscriptionId ||
    item.quantity !== 1 ||
    item.price.id !== stripePriceId ||
    item.price.currency !== currency ||
    item.price.recurring?.interval !== terms.interval ||
    item.price.recurring.interval_count !== terms.intervalCount ||
    (binding.stripeSubscriptionItemId && binding.stripeSubscriptionItemId !== item.id)
  )
    return mismatch("applied terms");
  return billingPeriod(subscription, item, status);
}

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
function billingPeriod(
  subscription: Stripe.Subscription,
  item: Stripe.SubscriptionItem,
  status: typeof SubscriptionStatus.Type,
): Result.Result<AppliedTerms, InvalidStripeResponse> {
  const { current_period_start: start, current_period_end: end } = item;
  if (!isTimestamp(start) || !isTimestamp(end) || end <= start)
    return Result.fail(invalidResponse(item.id, "billing period"));
  const { cancel_at: cutoff, cancel_at_period_end: atPeriodEnd } = subscription;
  if (cutoff !== null && !isTimestamp(cutoff))
    return Result.fail(invalidResponse(subscription.id, "cancel_at"));
  if (cutoff === null && typeof atPeriodEnd !== "boolean")
    return Result.fail(invalidResponse(subscription.id, "cancel_at_period_end"));
  const accessEnd = cutoff ?? (atPeriodEnd ? end : null);
  return Result.succeed({
    accessEndsAt: accessEnd === null ? null : new Date(accessEnd * 1000),
    stripeSubscriptionId: subscription.id,
    stripeSubscriptionItemId: item.id,
    status,
    currentPeriodStartAt: new Date(start * 1000),
    currentPeriodEndAt: new Date(end * 1000),
  });
}

const initialInvoice = Effect.fnUntraced(function* (
  client: Stripe,
  { binding, stripeCustomerId }: StartBinding,
  subscription: Stripe.Subscription,
) {
  const stripeInvoiceId =
    binding.stripeInvoiceId ??
    (yield* findInitialInvoice(client, stripeCustomerId, subscription.id));
  // A renewal can replace latest_invoice. Only the initial invoice proves Start settlement.
  const latest = subscription.latest_invoice;
  if (
    latest &&
    typeof latest === "object" &&
    latest.object === "invoice" &&
    latest.id === stripeInvoiceId
  )
    return latest;
  return yield* readInvoice(client, stripeInvoiceId);
});

export function verifyInitialInvoice(
  { binding, terms, stripeCustomerId }: StartBinding,
  invoice: Stripe.Invoice,
  stripeSubscriptionId: string,
): Result.Result<void, DirectMismatch | InvalidStripeResponse> {
  const { currency, subscriptionId } = terms;
  if (
    !invoice.status ||
    !["paid", "draft", "open", "void", "uncollectible"].includes(invoice.status)
  )
    return Result.fail(invalidResponse(invoice.id, "invoice status"));
  const parent = invoice.parent?.subscription_details;
  const snapshot = parent?.metadata?.synza_subscription_id;
  if (
    id(invoice.customer) !== stripeCustomerId ||
    invoice.currency !== currency ||
    invoice.billing_reason !== "subscription_create" ||
    invoice.parent?.type !== "subscription_details" ||
    id(parent?.subscription ?? null) !== stripeSubscriptionId ||
    (invoice.status !== "draft" &&
      (!binding.stripeInvoiceId || snapshot != null) &&
      snapshot !== subscriptionId)
  )
    return Result.fail(new DirectMismatch({ subscriptionId, field: "initial invoice" }));
  return Result.succeed(undefined);
}

export const initialPayment = Effect.fnUntraced(function* (
  client: Stripe,
  invoice: Stripe.Invoice,
  stripeCustomerId: string,
  status: typeof SubscriptionStatus.Type,
) {
  // Terminal status excludes activation even if the initial invoice was settled.
  if (status === "incomplete_expired" || status === "canceled") {
    const reason = status === "incomplete_expired" ? ("expired" as const) : ("canceled" as const);
    return { _tag: "Terminal", reason } as const;
  }
  if (invoice.status === "paid") {
    return { _tag: "Paid", applied: status === "active" } as const;
  }
  if (invoice.status === "void" || invoice.status === "uncollectible")
    return { _tag: "Pending" } as const;
  return yield* resolveInvoicePayment(client, invoice, stripeCustomerId);
});
export type VerifiedInitial = Effect.Success<ReturnType<typeof verifyInitial>>;
export interface AppliedTerms {
  readonly accessEndsAt: Date | null;
  readonly stripeSubscriptionId: string;
  readonly stripeSubscriptionItemId: string;
  readonly status: typeof SubscriptionStatus.Type;
  readonly currentPeriodStartAt: Date;
  readonly currentPeriodEndAt: Date;
}
export const SubscriptionStatus = Schema.Literals([
  "active",
  "trialing",
  "incomplete",
  "incomplete_expired",
  "past_due",
  "unpaid",
  "paused",
  "canceled",
]);
const isStatus = Schema.is(SubscriptionStatus);
const isTimestamp = Schema.is(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000 })),
);
class DirectMismatch extends Data.TaggedError("DirectMismatch")<{
  subscriptionId: string;
  field: string;
}> {}
