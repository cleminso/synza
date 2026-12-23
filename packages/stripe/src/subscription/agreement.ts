/* Verify the existing Stripe agreement and accept only observations that still own it. */
import { Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptAgreement,
  billingTransaction,
  readStartTerms,
  SubscriptionUnknown,
} from "synza/provider";
import type { AgreementFacts } from "synza/provider";

import { readPriceMappings } from "#catalog/mappings.ts";
import type { StripeContext } from "#setup/context.ts";
import { options } from "#setup/protocol.ts";
import { id, read, validId, validPage } from "#setup/read.ts";

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
export const bindingFor = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  { tables }: StripeContext,
  where: { stripeSubscriptionId: string } | { currentAssignmentId: string },
) {
  const rows = yield* tx.all(
    tables.synza_stripe_subscription
      .where(where)
      .include({ stripeCustomerMapping: true, currentAssignment: true })
      .limit(2),
  );
  if (rows.length > 1) return yield* new SubscriptionUnknown();
  const row = rows[0];
  if (!row?.currentAssignmentId) return;
  const { stripeCustomerMapping: owner, currentAssignment: source, stripeSubscriptionId } = row;
  if (
    !owner ||
    !source ||
    !validId(stripeSubscriptionId) ||
    source.customerId !== owner.customerId ||
    source.phase !== "accepted" ||
    !source.billingInterval
  )
    return yield* new SubscriptionUnknown();
  return { row, source, customerRef: owner.stripeCustomerId, subscriptionId: stripeSubscriptionId };
});

export type Binding = NonNullable<Effect.Success<ReturnType<typeof bindingFor>>>;

export function selectionTerms(
  tx: JazzTransaction,
  { tables }: StripeContext,
  selectionId: string,
) {
  return readStartTerms(tx, tables, selectionId, (reads, version) =>
    readPriceMappings(reads, tables, version),
  );
}

// @lat: [[stripe#Operation identity and correlation]]
export const changeTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: Binding,
  selectionId: string,
) {
  const source = yield* selectionTerms(tx, ctx, binding.source.id);
  const target = yield* selectionTerms(tx, ctx, selectionId);
  if (target.sourceAssignmentId !== source.selectionId || target.customerId !== source.customerId)
    return yield* new SubscriptionUnknown();
  return { source, target };
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
export const checkBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: Binding,
) {
  const current = yield* bindingFor(tx, ctx, { stripeSubscriptionId: binding.subscriptionId });
  return yield* validateBinding(binding, current);
});

export const validateBinding = Effect.fnUntraced(function* (
  binding: Binding,
  current: Binding | undefined,
) {
  const owner = yield* validateOwnership(binding, current);
  if (owner.row.observationRevision !== binding.row.observationRevision)
    return yield* new SubscriptionUnknown();
  return owner.row;
});

export const validateOwnership = Effect.fnUntraced(function* (
  binding: Binding,
  current: Binding | undefined,
) {
  const { source, row } = binding;
  if (
    !current ||
    current.row.id !== row.id ||
    current.customerRef !== binding.customerRef ||
    current.row.stripeCustomerMappingId !== row.stripeCustomerMappingId ||
    current.source.id !== source.id ||
    current.source.endedAt?.getTime() !== source.endedAt?.getTime() ||
    current.source.planVersionId !== source.planVersionId ||
    current.source.billingInterval !== source.billingInterval ||
    current.source.billingIntervalCount !== source.billingIntervalCount ||
    current.row.stripeSubscriptionItemId !== row.stripeSubscriptionItemId ||
    current.row.stripeSubscriptionScheduleId !== row.stripeSubscriptionScheduleId ||
    current.row.replacementSubscriptionId !== row.replacementSubscriptionId ||
    current.row.replacementInvoiceId !== row.replacementInvoiceId ||
    current.row.pendingMutation !== row.pendingMutation
  )
    return yield* new SubscriptionUnknown();
  return current;
});

// @lat: [[stripe#Operation identity and correlation]]
export const checkStartInvoice = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  row: Binding["row"],
  invoiceId: string,
) {
  if (row.stripeInvoiceId === invoiceId) return;
  const table = ctx.tables.synza_stripe_subscription;
  if (
    row.stripeInvoiceId ||
    Option.isSome(yield* tx.one(table.where({ stripeInvoiceId: invoiceId }).select("id"))) ||
    Option.isSome(yield* tx.one(table.where({ replacementInvoiceId: invoiceId }).select("id")))
  )
    return yield* new SubscriptionUnknown();
});

export function owns(binding: Binding, sub: Stripe.Subscription) {
  return (
    sub?.object === "subscription" &&
    sub.id === binding.subscriptionId &&
    id(sub.customer) === binding.customerRef
  );
}

export function instant(seconds: number | null | undefined) {
  return typeof seconds === "number" &&
    Number.isSafeInteger(seconds) &&
    seconds >= 0 &&
    seconds <= 8640000000000
    ? new Date(seconds * 1000)
    : undefined;
}

export function itemPeriod(item: Stripe.SubscriptionItem | undefined) {
  const from = instant(item?.current_period_start);
  const to = instant(item?.current_period_end);
  return from && to && from < to
    ? { currentPeriodStartAt: from, currentPeriodEndAt: to }
    : undefined;
}

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
export const observe = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  sub: Stripe.Subscription,
) {
  if (!owns(binding, sub)) return yield* new SubscriptionUnknown();
  const { status, items, cancel_at, cancel_at_period_end } = sub;
  if (status === "canceled") return terminal(binding, instant(sub.ended_at));
  if (!currentStatus(status)) return yield* new SubscriptionUnknown();
  const restricted = status === "paused" || status === "unpaid";
  const itemId = binding.row.stripeSubscriptionItemId;
  const { source } = binding;
  const needsTerms =
    (status === "active" || status === "trialing") &&
    (source.eligibility === "ineligible" || source.accessEndsAt !== null);
  const restoration = needsTerms
    ? yield* Effect.result(restorationItem(ctx, sub, itemId))
    : undefined;
  let item = restoration
    ? restoration._tag === "Success"
      ? restoration.success
      : undefined
    : validPage(items)
      ? items.data.find((i) => i?.id === itemId)
      : undefined;
  if (!needsTerms && !restricted && !item && validPage(items) && items.has_more && itemId) {
    const candidate = yield* read(itemId, "subscriptionItems.retrieve", () =>
      ctx.stripe.subscriptionItems.retrieve(itemId, {}, options),
    );
    if (candidate.id === itemId && candidate.subscription === sub.id) item = candidate;
  }
  const period = itemPeriod(item);
  const cutoff =
    cancel_at !== null
      ? instant(cancel_at)
      : cancel_at_period_end === true
        ? period?.currentPeriodEndAt
        : cancel_at_period_end === false
          ? null
          : undefined;
  const restore =
    needsTerms &&
    item &&
    item.quantity === 1 &&
    validId(item.price?.id) &&
    (item.price.currency === undefined || item.price.currency === sub.currency)
      ? { priceId: item.price.id, currency: sub.currency }
      : undefined;
  return {
    binding,
    status,
    cutoff,
    period,
    eligibility: restricted ? "ineligible" : undefined,
    restore,
    itemFailure: restoration?._tag === "Failure" ? restoration.failure : undefined,
    incomplete: cutoff === undefined || (needsTerms && !restore),
    endedAt: undefined,
  } as const;
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
const restorationItem = Effect.fnUntraced(function* (
  ctx: StripeContext,
  sub: Stripe.Subscription,
  itemId: string | null,
) {
  if (!validId(itemId)) return;
  let page = sub.items;
  let match: Stripe.SubscriptionItem | undefined;
  const seen = new Set<string>();
  while (validPage(page) && page.data.length) {
    for (const item of page.data) {
      if (
        !validId(item?.id) ||
        seen.has(item.id) ||
        (item.subscription !== undefined && item.subscription !== sub.id)
      )
        return;
      seen.add(item.id);
      if (item.id === itemId) match = item;
    }
    if (!page.has_more) return match;
    const starting_after = page.data[page.data.length - 1].id;
    page = yield* read(sub.id, "subscriptionItems.list", () =>
      ctx.stripe.subscriptionItems.list(
        { subscription: sub.id, starting_after, limit: 100 },
        options,
      ),
    );
  }
});

const currentStatus = Schema.is(
  Schema.Literals(["active", "trialing", "past_due", "paused", "unpaid"]),
);

export function terminal(binding: Binding, endedAt: Date | undefined) {
  return {
    binding,
    status: "canceled",
    cutoff: undefined,
    period: undefined,
    eligibility: undefined,
    restore: undefined,
    itemFailure: undefined,
    incomplete: false,
    endedAt,
  } as const;
}
export type Observation = Effect.Success<ReturnType<typeof observe>>;

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function mutation(key: string | null) {
  if (!key) return;
  const [form, id, freeId, appliedId] = key.split(":");
  if (form === "end" || form === "resume" || form === "clear")
    return {
      action: form === "end" ? "cancel" : "resume",
      freeId: freeId || undefined,
      appliedId,
    } as const;
  if (form === "attach" || form === "schedule") return { action: form, selectionId: id } as const;
  return { action: "unknown" } as const;
}

// A missing field is not evidence of release. Outstanding intent needs its own verification.
export function detachedSchedule(binding: Binding, sub: Stripe.Subscription) {
  return (
    !!binding.row.stripeSubscriptionScheduleId &&
    sub.schedule === null &&
    !binding.row.pendingMutation
  );
}

// @lat: [[subscription#Renewal and payment failure]]
export function restriction(observation: Observation): Observation {
  if (observation.status === "canceled") return observation;
  const { cutoff, binding } = observation;
  const previous = binding.source.accessEndsAt;
  return {
    ...observation,
    restore: undefined,
    cutoff: cutoff && (!previous || cutoff < previous) ? cutoff : undefined,
  };
}

// @lat: [[subscription#Renewal and payment failure]]
export const restrictAgreement = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  notify: (id: string) => Effect.Effect<void>,
  pendingAnchor?: Date,
) {
  const loss = restriction(observation);
  const terminated = loss.status === "canceled";
  if (loss.eligibility !== "ineligible" && !terminated && !loss.cutoff) {
    // @lat: [[webhookProcessing#Concurrency and ordering]]
    // Recovery preserves source access but rules out activation from an older active read.
    const retain = pendingAnchor && !loss.binding.row.replacementAnchorAt;
    if (!retain && loss.status !== "past_due" && loss.status !== "trialing") return;
    // No target can activate during attachment. Payment recovery still permits scheduling.
    if (
      loss.status === "past_due" &&
      mutation(loss.binding.row.pendingMutation)?.action === "attach"
    )
      return;
    return yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const row = yield* checkBinding(tx, ctx, loss.binding);
        yield* tx.update(ctx.tables.synza_stripe_subscription, row.id, {
          observationRevision: row.observationRevision + 1,
          ...(retain && { replacementAnchorAt: pendingAnchor }),
        });
      }),
    );
  }
  const { changed } = yield* billingTransaction(ctx.db, (tx) =>
    recordAgreement(tx, ctx, loss, { ...(terminated && confirmedIntent(loss)), pendingAnchor }),
  );
  if (changed) yield* notify(changed);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function confirmedIntent({ binding, cutoff, status }: Observation) {
  const pending = mutation(binding.row.pendingMutation);
  if (!pending) return {};
  const clear =
    status === "canceled" ||
    (pending.action === "cancel" ? !!cutoff : pending.action === "resume" && cutoff === null);
  return {
    clear,
    confirmFreeId: clear && pending.action === "cancel" ? pending.freeId : undefined,
  };
}

// @lat: [[subscription#Renewal and payment failure]]
export const recordAgreement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  observation: Observation,
  intent?: {
    clear?: boolean;
    pendingAnchor?: Date | undefined;
    confirmFreeId?: string | undefined;
    invoiceId?: string | undefined;
    clearChangeId?: string | undefined;
    detached?: boolean;
  },
) {
  const { binding, status, restore, cutoff } = observation;
  const current = yield* checkBinding(tx, ctx, binding);
  const { source } = binding;
  const terminated = status === "canceled";
  if (restore) {
    const terms = yield* selectionTerms(tx, ctx, source.id).pipe(
      Effect.mapError((error) => (error._tag === "JazzError" ? error : new SubscriptionUnknown())),
    );
    if (restore.priceId !== terms.priceId || restore.currency !== terms.currency)
      return yield* new SubscriptionUnknown();
  }
  const facts: AgreementFacts = {
    customerId: source.customerId,
    assignmentId: source.id,
    terminated,
    eligibility: restore ? "eligible" : observation.eligibility,
    cutoff,
    confirmFreeId: intent?.confirmFreeId,
    clearChangeId: intent?.clearChangeId,
  };
  const result = yield* acceptAgreement(tx, ctx.tables, ctx.catalog, facts);
  if (intent?.invoiceId) yield* checkStartInvoice(tx, ctx, current, intent.invoiceId);
  yield* persistAgreement(tx, ctx, observation, intent);
  return result;
});

export const persistAgreement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  { binding: { row }, status, period, endedAt }: Observation,
  intent?: {
    clear?: boolean;
    invoiceId?: string | undefined;
    itemId?: string | undefined;
    pendingAnchor?: Date | undefined;
    detached?: boolean;
  },
) {
  yield* tx.update(ctx.tables.synza_stripe_subscription, row.id, {
    status,
    ...(intent?.itemId && { stripeSubscriptionItemId: intent.itemId }),
    ...(intent?.pendingAnchor && { replacementAnchorAt: intent.pendingAnchor }),
    ...(intent?.detached && { stripeSubscriptionScheduleId: null }),
    // End and delayed Start evidence can already show the unaccepted target period.
    ...(!row.replacementSubscriptionId && period),
    observationRevision: row.observationRevision + 1,
    ...(endedAt && { endedAt }),
    ...(intent?.invoiceId && { stripeInvoiceId: intent.invoiceId }),
    ...((status === "canceled" || intent?.clear) && { pendingMutation: null }),
  });
});
