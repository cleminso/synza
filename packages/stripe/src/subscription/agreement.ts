/* Verify the existing Stripe agreement and accept only observations that still own it. */
import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptAgreement,
  changeMappings,
  commercialFields,
  billingTransaction,
  resolveTerms,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type { AgreementFacts, PaidChange, SubscriptionWithVersion } from "synza/provider";

import { readPriceMappings } from "#catalog/mappings.ts";
import type { SynzaStripeSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { options } from "#setup/protocol.ts";
import { id, read, validId, validPage } from "#setup/read.ts";

import { retrieveSubscription } from "./discovery.ts";
import { unknownOutcome } from "./requests.ts";
import { inspectSchedule } from "./schedule.ts";

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
export const readAgreement = Effect.fnUntraced(function* (
  { tables }: StripeContext,
  tx: JazzTransaction,
  reference: string | SubscriptionWithVersion,
) {
  // Commands already read this assignment in tx. Deliveries and later transactions need a fresh join.
  const table = tables.synza_stripe_subscription;
  const stripeCustomerMapping = tables.synza_stripe_customer.select(
    "customerId",
    "stripeCustomerId",
  );
  const rows =
    typeof reference === "string"
      ? yield* tx.all(
          table
            .where({ stripeSubscriptionId: reference })
            .include({
              stripeCustomerMapping,
              currentAssignment: tables.synza_subscription.include({
                planVersion: tables.synza_plan_version.select("id", ...commercialFields),
              }),
            })
            .limit(2),
        )
      : yield* tx.all(
          table
            .where({ currentAssignmentId: reference.id })
            .include({ stripeCustomerMapping })
            .limit(2),
        );
  if (rows.length > 1) return yield* new SubscriptionUnknown();
  const row: (typeof rows)[number] & { currentAssignment?: SubscriptionWithVersion | null } =
    rows[0];
  if (!row?.currentAssignmentId) return;
  const { stripeCustomerMapping: owner, stripeSubscriptionId } = row;
  const source = typeof reference === "string" ? row.currentAssignment : reference;
  if (
    !owner ||
    !source ||
    !validId(stripeSubscriptionId) ||
    source.customerId !== owner.customerId ||
    source.phase !== "accepted" ||
    !source.billingInterval
  )
    return yield* new SubscriptionUnknown();
  return {
    ...row,
    mutation: mutation(row.pendingMutation),
    currentAssignment: source,
    stripeCustomerMapping: owner,
    stripeSubscriptionId,
  };
});

export type Agreement = NonNullable<Effect.Success<ReturnType<typeof readAgreement>>>;

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const readPaidChange = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  { source, target }: PaidChange,
  current: SubscriptionWithVersion,
) {
  const binding = yield* readAgreement(ctx, tx, current);
  if (
    !binding ||
    current.id !== source.selectionId ||
    current.endedAt ||
    binding.currentAssignment.customerId !== source.customerId
  )
    return yield* new SubscriptionUnknown();
  return { binding, existing: "selectionId" in target ? target : undefined };
});

// @lat: [[stripe#Operation identity and correlation]]
export function selectionTerms(
  { tables }: StripeContext,
  tx: JazzTransaction,
  selection: Parameters<typeof resolveTerms>[2],
) {
  return resolveTerms({ tables }, tx, selection, (reads, version) =>
    readPriceMappings(reads, tables, version),
  );
}

// @lat: [[stripe#Operation identity and correlation]]
export const changeTerms = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
  selection: Parameters<typeof resolveTerms>[2],
) {
  const mappings = changeMappings((reads, version) =>
    readPriceMappings(reads, ctx.tables, version),
  );
  const source = yield* resolveTerms(ctx, tx, binding.currentAssignment, mappings);
  const target = yield* resolveTerms(ctx, tx, selection, mappings);
  if (target.sourceAssignmentId !== source.selectionId || target.customerId !== source.customerId)
    return yield* new SubscriptionUnknown();
  return { source, target };
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
export const checkAgreement = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
) {
  const current = yield* readAgreement(ctx, tx, binding.stripeSubscriptionId);
  return yield* validateAgreement(binding, current);
});

export const validateAgreement = Effect.fnUntraced(function* (
  binding: Agreement,
  current: Agreement | undefined,
  mode: "current" | "attachment" = "current",
) {
  if (
    !current ||
    current.id !== binding.id ||
    current.stripeCustomerMappingId !== binding.stripeCustomerMappingId ||
    current.stripeCustomerMapping.stripeCustomerId !==
      binding.stripeCustomerMapping.stripeCustomerId ||
    current.currentAssignmentId !== binding.currentAssignmentId ||
    current.currentAssignment.endedAt?.getTime() !== binding.currentAssignment.endedAt?.getTime() ||
    (mode === "attachment"
      ? current.pendingMutation !== binding.pendingMutation ||
        current.stripeSubscriptionScheduleId !== null
      : current.observationRevision !== binding.observationRevision)
  )
    return yield* new SubscriptionUnknown();
  return current;
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
// Every lifecycle write supersedes older observations. Historical Invoice links do not.
type Update = Partial<
  Omit<
    SynzaStripeSubscription,
    "id" | "observationRevision" | "stripeSubscriptionId" | "stripeCustomerMappingId"
  >
>;
export function updateAgreement(
  ctx: StripeContext,
  tx: JazzTransaction,
  agreement: Agreement,
  changes: Update & { currentAssignmentId?: never },
): Effect.Effect<Agreement, import("jazz-tools/effect").JazzError>;
export function updateAgreement(
  ctx: StripeContext,
  tx: JazzTransaction,
  agreement: Agreement,
  changes: Update,
): Effect.Effect<Agreement | undefined, import("jazz-tools/effect").JazzError>;
export function updateAgreement(
  ctx: StripeContext,
  tx: JazzTransaction,
  agreement: Agreement,
  changes: Update,
) {
  const update = { ...changes, observationRevision: agreement.observationRevision + 1 };
  return tx.update(ctx.tables.synza_stripe_subscription, agreement.id, update).pipe(
    Effect.map(() => {
      // Only the original source can authorize a dependent mutation. Never fabricate a joined successor.
      if (
        update.currentAssignmentId &&
        update.currentAssignmentId !== agreement.currentAssignmentId
      )
        return;
      return {
        ...agreement,
        ...update,
        mutation:
          update.pendingMutation === undefined
            ? agreement.mutation
            : mutation(update.pendingMutation),
      };
    }),
  );
}

// @lat: [[stripe#Operation identity and correlation]]
export const checkInvoiceClaim = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  retained: string | null,
  invoiceId: string,
) {
  if (retained === invoiceId) return;
  const table = ctx.tables.synza_stripe_subscription;
  // Both roles share one namespace. An empty read fences competing first claims.
  if (
    retained ||
    (yield* tx.all(
      ctx.tables
        .union([
          table.where({ stripeInvoiceId: invoiceId }),
          table.where({ replacementInvoiceId: invoiceId }),
        ])
        .limit(1),
    )).length
  )
    return yield* new SubscriptionUnknown();
});

function owns(binding: Agreement, sub: Stripe.Subscription) {
  return (
    sub?.object === "subscription" &&
    sub.id === binding.stripeSubscriptionId &&
    id(sub.customer) === binding.stripeCustomerMapping.stripeCustomerId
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
  binding: Agreement,
  sub: Stripe.Subscription,
) {
  if (!owns(binding, sub)) return yield* new SubscriptionUnknown();
  const { status, items, cancel_at, cancel_at_period_end } = sub;
  if (status === "canceled") return terminal(binding, instant(sub.ended_at));
  if (!currentStatus(status)) return yield* new SubscriptionUnknown();
  const restricted = status === "paused" || status === "unpaid";
  const itemId = binding.stripeSubscriptionItemId;
  const source = binding.currentAssignment;
  const needsTerms =
    (status === "active" || status === "trialing") &&
    (source.eligibility === "ineligible" || source.accessEndsAt !== null);
  let restoration = needsTerms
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
    restoration = yield* Effect.result(
      read(itemId, "subscriptionItems.retrieve", () =>
        ctx.stripe.subscriptionItems.retrieve(itemId, {}, options),
      ),
    );
    if (restoration._tag === "Success") {
      const candidate = restoration.success;
      if (candidate?.id === itemId && candidate.subscription === sub.id) item = candidate;
    }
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

export function terminal(binding: Agreement, endedAt: Date | undefined) {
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
function mutation(key: string | null) {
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

// @lat: [[stripe#Subscription operations]]
export const ownedSchedule = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  sub: Stripe.Subscription,
  response?: Stripe.SubscriptionSchedule,
) {
  const key = binding.stripeSubscriptionScheduleId;
  const conflict = new SubscriptionConflict({ selectionId: binding.currentAssignment.id });
  if (!validId(key) || id(sub.schedule) !== key) return yield* conflict;
  const schedule =
    response ??
    (yield* read(key, "subscriptionSchedules.retrieve", () =>
      ctx.stripe.subscriptionSchedules.retrieve(key, {}, options),
    ));
  if (schedule?.object !== "subscription_schedule" || schedule.id !== key)
    return yield* new SubscriptionUnknown();
  const owned = inspectSchedule(schedule, sub);
  if (!owned) return yield* conflict;
  return owned;
});

// @lat: [[stripe#Subscription operations]]
export const updatedSubscription = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  schedule: Stripe.SubscriptionSchedule,
) {
  if (
    schedule?.object !== "subscription_schedule" ||
    schedule.id !== binding.stripeSubscriptionScheduleId ||
    id(schedule.subscription) !== binding.stripeSubscriptionId ||
    id(schedule.customer) !== binding.stripeCustomerMapping.stripeCustomerId
  )
    return yield* new SubscriptionUnknown();
  if (schedule.subscription && typeof schedule.subscription === "object")
    return schedule.subscription;
  return yield* retrieveSubscription(ctx.stripe, binding.stripeSubscriptionId, "terms").pipe(
    Effect.mapError(unknownOutcome),
  );
});

// A missing field is not evidence of release. Outstanding intent needs its own verification.
export function detachedSchedule(binding: Agreement, sub: Stripe.Subscription) {
  return (
    !!binding.stripeSubscriptionScheduleId && sub.schedule === null && !binding.pendingMutation
  );
}

// @lat: [[subscription#Renewal and payment failure]]
export function restriction(observation: Observation): Observation {
  if (observation.status === "canceled") return observation;
  const { cutoff, binding } = observation;
  const previous = binding.currentAssignment.accessEndsAt;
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
  pendingAnchor?: Date,
) {
  const loss = restriction(observation);
  const terminated = loss.status === "canceled";
  if (loss.eligibility !== "ineligible" && !terminated && !loss.cutoff) {
    // @lat: [[webhookProcessing#Concurrency and ordering]]
    // Recovery preserves source access but rules out activation from an older active read.
    const retain = pendingAnchor && !loss.binding.replacementAnchorAt;
    if (!retain && loss.status !== "past_due" && loss.status !== "trialing") return;
    // No target can activate during attachment. Payment recovery still permits scheduling.
    if (loss.status === "past_due" && loss.binding.mutation?.action === "attach") return;
    yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const row = yield* checkAgreement(ctx, tx, loss.binding);
        yield* updateAgreement(ctx, tx, row, {
          ...(retain && { replacementAnchorAt: pendingAnchor }),
        });
      }),
    );
    return undefined;
  }
  const { changed } = yield* billingTransaction(ctx.db, (tx) =>
    recordAgreement(ctx, tx, loss, { ...(terminated && confirmedIntent(loss)), pendingAnchor }),
  );
  return changed;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function confirmedIntent({ binding, cutoff, status }: Observation) {
  const pending = binding.mutation;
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
  ctx: StripeContext,
  tx: JazzTransaction,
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
  const current = yield* checkAgreement(ctx, tx, binding);
  const source = current.currentAssignment;
  const terminated = status === "canceled";
  if (restore) {
    const terms = yield* selectionTerms(ctx, tx, source).pipe(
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
  const result = yield* acceptAgreement(ctx, tx, facts);
  if (intent?.invoiceId)
    yield* checkInvoiceClaim(ctx, tx, current.stripeInvoiceId, intent.invoiceId);
  const next = yield* persistAgreement(ctx, tx, observation, intent);
  return { ...result, next };
});

export function persistAgreement(
  ctx: StripeContext,
  tx: JazzTransaction,
  { binding: row, status, period, endedAt }: Observation,
  intent?: {
    clear?: boolean;
    invoiceId?: string | undefined;
    itemId?: string | undefined;
    currentAssignmentId?: string | undefined;
    pendingAnchor?: Date | undefined;
    detached?: boolean;
  },
) {
  return updateAgreement(ctx, tx, row, {
    status,
    ...(intent?.currentAssignmentId && { currentAssignmentId: intent.currentAssignmentId }),
    ...(intent?.itemId && { stripeSubscriptionItemId: intent.itemId }),
    ...(intent?.pendingAnchor && { replacementAnchorAt: intent.pendingAnchor }),
    ...(intent?.detached && { stripeSubscriptionScheduleId: null }),
    // End and delayed Start evidence can already show the unaccepted target period.
    ...(!row.replacementSubscriptionId && period),
    ...(endedAt && { endedAt }),
    ...(intent?.invoiceId && { stripeInvoiceId: intent.invoiceId }),
    ...((status === "canceled" || intent?.clear) && { pendingMutation: null }),
  });
}
