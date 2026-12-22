/* Verify Stripe Subscription ownership, status, applied terms and adjustment evidence. */
import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { PriceMapping, RenewalEvidence } from "synza/provider";

import { readPriceMappings } from "#catalog/mappings.ts";
import type {
  app,
  SynzaSubscription,
  SynzaStripeSubscription,
} from "#jazz/bindings/jazz.generated.ts";
import { options } from "#setup/protocol.ts";
import { id, read, validId, validPage } from "#setup/read.ts";

import { uniqueMatch, invalidEvidence, unresolved } from "./requests.ts";

export type Observation = Effect.Success<ReturnType<typeof observeSubscription>>;
type Scope = {
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  stripeSubscriptionItemId: string | null;
  stripeSubscriptionScheduleId: string | null;
  replacement?: Pick<SynzaSubscription, "id" | "phase" | "boundaryAt"> | null;
};

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
export const observeSubscription = Effect.fnUntraced(function* (
  client: Stripe,
  scope: Scope,
  expand: string[],
) {
  const { stripeSubscriptionId, replacement: target, stripeSubscriptionScheduleId: owned } = scope;
  const sub = yield* read(stripeSubscriptionId, "Subscription", () =>
    client.subscriptions.retrieve(stripeSubscriptionId, { expand }, options),
  );
  const facts = yield* verifyObservation(client, sub, scope);
  const start = sub.items?.data?.[0]?.current_period_start;
  // After automatic release a later renewal no longer shows the original phase boundary.
  if (
    owned &&
    target?.phase === "scheduled" &&
    target.boundaryAt &&
    !sub.schedule &&
    sub.status === "active" &&
    sub.metadata?.synza_subscription_id === target.id &&
    start &&
    start * 1000 > target.boundaryAt.getTime()
  ) {
    const history = yield* read(owned, "Schedule", () =>
      client.subscriptionSchedules.retrieve(owned, {}, options),
    ).pipe(Effect.result);
    return { ...facts, history };
  }
  return facts;
});

export const verifyObservation = Effect.fnUntraced(function* (
  client: Stripe,
  sub: Stripe.Subscription,
  scope: Scope,
) {
  const { stripeSubscriptionId, stripeSubscriptionItemId: itemId } = scope;
  const verified = yield* verifyStatus(sub, scope);
  if (verified.status === "canceled") return verified;
  if (
    verified.eligibility !== "eligible" &&
    (verified.cutoff !== undefined || !sub.cancel_at_period_end || !sub.items?.has_more)
  )
    return verified;

  // A failed item lookup cannot invalidate an explicit End or its verified clearance.
  const lookup = yield* Effect.result(
    uniqueMatch<Stripe.SubscriptionItem>(
      stripeSubscriptionId,
      "Subscription item",
      (cursor) =>
        cursor
          ? client.subscriptionItems.list(
              { subscription: stripeSubscriptionId, starting_after: cursor, limit: 100 },
              options,
            )
          : Promise.resolve(sub.items),
      (row) => row.id === itemId,
    ),
  );
  if (lookup._tag === "Failure")
    return { ...verified, ...periodFacts(sub), itemFailure: lookup.failure };

  const facts = periodFacts(sub, lookup.success);
  if (verified.eligibility !== "eligible") return { ...verified, ...facts };

  if (!facts.period)
    return {
      ...verified,
      ...facts,
      itemFailure: invalidEvidence(stripeSubscriptionId, "billing period"),
    };
  const terms = yield* Effect.result(itemTerms(sub, lookup.success, stripeSubscriptionId));
  return terms._tag === "Failure"
    ? { ...verified, ...facts, itemFailure: terms.failure }
    : { ...verified, ...facts, terms: terms.success };
});

export function verifiedOutcome(
  observation: { status: "canceled" } | { cutoff: Date | null | undefined },
): RenewalEvidence["outcome"] {
  if (!("cutoff" in observation)) return "terminated";
  return observation.cutoff === undefined ? "unknown" : observation.cutoff ? "end" : "clear";
}

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
const verifyStatus = Effect.fnUntraced(function* (
  sub: Stripe.Subscription,
  { stripeSubscriptionId, stripeCustomerId, stripeSubscriptionItemId: itemId }: Scope,
) {
  if (
    sub?.object !== "subscription" ||
    sub.id !== stripeSubscriptionId ||
    id(sub.customer) !== stripeCustomerId
  )
    return yield* unresolved(stripeSubscriptionId, "Subscription owner");
  const owner = {
    stripeSubscriptionId,
    stripeCustomerId,
    sub,
    periodEnd: sub.cancel_at_period_end,
  };
  const status: string = sub.status;
  switch (status) {
    case "canceled":
      return {
        ...owner,
        status,
        endedAt: sub.ended_at == null ? null : date(sub.ended_at),
      } as const;
    case "past_due":
    case "unpaid":
    case "paused":
      return {
        ...owner,
        status,
        eligibility: status === "past_due" ? "preserve" : "ineligible",
        ...billingPeriod(sub, itemId),
      } as const;
    case "active":
    case "trialing":
      return { ...owner, status, eligibility: "eligible", itemId } as const;
    default:
      return yield* unresolved(stripeSubscriptionId, "eligibility");
  }
});

// Loss of access and recovery status do not depend on item availability.
function billingPeriod(sub: Stripe.Subscription, itemId: string | null) {
  const matches =
    validPage(sub.items) && !sub.items.has_more && itemId
      ? sub.items.data.filter((item) => item?.id === itemId)
      : [];
  const item = matches.length === 1 ? matches[0] : undefined;
  return periodFacts(sub, item);
}

function periodFacts(sub: Stripe.Subscription, item?: Stripe.SubscriptionItem) {
  const owned = item && (item.subscription === undefined || item.subscription === sub.id);
  const start = owned ? date(item.current_period_start) : null;
  const end = owned ? date(item.current_period_end) : null;
  const period =
    start && end && start < end
      ? { currentPeriodStartAt: start, currentPeriodEndAt: end }
      : undefined;
  return { period, cutoff: observedCutoff(sub, start && end && start >= end ? null : end) };
}

const supportedStatus = Schema.is(
  Schema.Literals(["active", "past_due", "unpaid", "paused", "incomplete"]),
);

export function singleItem({ items }: Stripe.Subscription) {
  if (validPage(items) && !items.has_more && items.data.length === 1) return items.data[0];
}

// @lat: [[stripe#Verification by operation]]
export const appliedTerms = Effect.fnUntraced(function* (
  sub: Stripe.Subscription,
  selectionId: string,
) {
  const item = singleItem(sub);
  if (!item) return yield* invalidEvidence(selectionId, "Subscription");
  const status = sub.status;
  if (!supportedStatus(status)) return yield* invalidEvidence(selectionId, "eligibility");
  const terms = yield* itemTerms(sub, item, selectionId);
  const start = date(item.current_period_start);
  const end = date(item.current_period_end);
  const cutoff = observedCutoff(sub, end);
  if (cutoff === undefined || typeof sub.cancel_at_period_end !== "boolean")
    return yield* invalidEvidence(selectionId, "cutoff");
  return {
    ...terms,
    cutoff,
    eligible: status === "active",
    observation: {
      stripeSubscriptionItemId: item.id,
      currentPeriodStartAt: start,
      currentPeriodEndAt: end,
      status,
    },
  };
});

// @lat: [[stripe#Verification by operation]]
export const verifyAppliedTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  target: SynzaSubscription & { planVersion: { priceCurrency: string | null } | null },
  evidence: { priceId: string; currency: string },
  source?: { planVersionId: string; choices: readonly PriceMapping[] },
) {
  const currency = target.planVersion?.priceCurrency;
  if (!currency || currency !== evidence.currency)
    return yield* invalidEvidence(target.id, "applied currency");

  const { planVersionId } = target;
  let choices;
  if (source?.planVersionId === planVersionId) choices = source.choices;
  else choices = yield* readPriceMappings(tx, tables, planVersionId);
  const price = choices.find(
    (row) =>
      row.interval === target.billingInterval && row.intervalCount === target.billingIntervalCount,
  );
  if (price?.priceId !== evidence.priceId)
    return yield* invalidEvidence(target.id, "applied terms");
  return { planVersionId, choices };
});

export const itemTerms = Effect.fnUntraced(function* (
  sub: Stripe.Subscription,
  item: Stripe.SubscriptionItem,
  selectionId: string,
) {
  if (item?.subscription !== undefined && item.subscription !== sub.id)
    return yield* unresolved(selectionId, "item owner");
  if (!validId(item?.id) || !validId(item.price?.id) || item.quantity !== 1)
    return yield* invalidEvidence(selectionId, "Subscription item");
  return { priceId: item.price.id, currency: sub.currency } as const;
});

function observedCutoff(sub: Stripe.Subscription, end: Date | null) {
  if (sub.cancel_at !== null) return date(sub.cancel_at) ?? undefined;
  if (typeof sub.cancel_at_period_end !== "boolean") return undefined;
  return sub.cancel_at_period_end ? (end ?? undefined) : null;
}

function date(seconds: number) {
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8640000000000
    ? new Date(seconds * 1000)
    : null;
}

// @lat: [[stripe#Operation identity and correlation]]
export function adjustmentInvoice(sub: Stripe.Subscription, target: string) {
  const invoice = sub.latest_invoice;
  if (
    !invoice ||
    typeof invoice === "string" ||
    invoice.object !== "invoice" ||
    !validId(invoice.id) ||
    invoice.billing_reason !== "subscription_update" ||
    id(invoice.customer) !== id(sub.customer) ||
    invoice.currency !== sub.currency ||
    invoice.parent?.type !== "subscription_details" ||
    id(invoice.parent.subscription_details?.subscription ?? null) !== sub.id
  )
    return;
  const selection = invoice.parent.subscription_details?.metadata?.synza_subscription_id;
  if (invoice.status_transitions?.finalized_at && selection === target) return invoice;
  // The pending update identifies the current payment. Its Invoice can still name the source.
  if (
    sub.pending_update?.metadata?.synza_subscription_id === target &&
    (selection == null || selection === sub.metadata?.synza_subscription_id)
  )
    return invoice;
}

// @lat: [[stripe#Verification by operation]]
export const replacementDecision = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  binding: SynzaStripeSubscription & { currentAssignment: SynzaSubscription | null },
  target: SynzaSubscription & { planVersion: { priceCurrency: string | null } | null },
  sub: Stripe.Subscription,
  voidedTarget?: string,
) {
  const selection = target.id;
  if (
    target.phase !== "pending" ||
    target.timing !== "immediate" ||
    target.sourceAssignmentId !== binding.currentAssignmentId ||
    target.id !== binding.replacementSubscriptionId ||
    sub.schedule
  )
    return yield* unresolved(selection, "replacement owner");
  const pending = sub.pending_update;
  if (pending && pending.metadata?.synza_subscription_id !== selection)
    return yield* unresolved(selection, "pending target");
  if (!pending && sub.metadata?.synza_subscription_id !== selection) {
    if (voidedTarget === selection || adjustmentInvoice(sub, selection)?.status === "void")
      return { decision: "closed" } as const;
    return yield* unresolved(selection, "missing replacement");
  }
  const items = pending?.subscription_items;
  const item = pending ? (items?.length === 1 ? items[0] : undefined) : singleItem(sub);
  if (!item || item.id !== binding.stripeSubscriptionItemId)
    return yield* unresolved(selection, "replacement item");
  const terms = yield* itemTerms(sub, item, selection);
  yield* verifyAppliedTerms(tx, tables, target, terms);
  if (pending) return { decision: "pending" } as const;
  // Resumption can apply an unpaid change. A cutoff refresh can record active
  // before payment is verified, but must not restore the restricted source.
  const adjustment = adjustmentInvoice(sub, selection);
  if (
    sub.status !== "active" ||
    sub.pause_collection ||
    ((binding.currentAssignment?.eligibility === "ineligible" || adjustment) &&
      adjustment?.status !== "paid")
  )
    return yield* unresolved(selection, "replacement eligibility or payment");
  return { decision: "applied", item: undefined } as const;
});
