/* Verify the existing Stripe agreement and accept only observations that still own it. */
import { Cause, Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptAgreement,
  independentFacts,
  commercialFields,
  billingTransaction,
  resolveTerms,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type { AgreementFacts } from "synza/provider";

import type { SynzaStripeSubscription, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read, validId, validPage } from "#setup/read.ts";

import { retrieveSubscription } from "./discovery.ts";
import { unknownOutcome } from "./requests.ts";
import { inspectSchedule, matchesScheduleOwner, validPhase } from "./schedule.ts";

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
export const readAgreement = Effect.fnUntraced(function* (
  { tables }: StripeContext,
  tx: JazzTransaction,
  reference: string | SynzaSubscription,
) {
  // The command's approved assignment predates this transaction.
  const table = tables.synza_stripe_subscription;
  const stripeCustomerMapping = tables.synza_stripe_customer.select(
    "synzaCustomerId",
    "stripeCustomerId",
  );
  const rows = yield* tx.all(
    table
      .where(
        typeof reference === "string"
          ? { stripeSubscriptionId: reference }
          : { currentAssignmentId: reference.id },
      )
      .include({
        stripeCustomerMapping,
        currentAssignment: tables.synza_subscription.include({
          planVersion: tables.synza_plan_version.select("id", ...commercialFields),
        }),
      })
      .limit(2),
  );
  if (rows.length > 1) return yield* new SubscriptionUnknown();
  const row = rows[0];
  if (!row?.currentAssignmentId) return;
  const { stripeCustomerMapping: owner, stripeSubscriptionId } = row;
  const source = row.currentAssignment;
  if (
    !owner ||
    !source ||
    !validId(stripeSubscriptionId) ||
    source.synzaCustomerId !== owner.synzaCustomerId ||
    source.phase !== "accepted" ||
    !source.billingInterval
  )
    return yield* new SubscriptionUnknown();
  if (
    typeof reference !== "string" &&
    (source.synzaCustomerId !== reference.synzaCustomerId ||
      source.planVersionId !== reference.planVersionId ||
      source.billingInterval !== reference.billingInterval ||
      source.billingIntervalCount !== reference.billingIntervalCount ||
      source.endedAt ||
      source.accessEndsAt?.getTime() !== reference.accessEndsAt?.getTime())
  )
    return yield* new SubscriptionConflict({ assignmentId: reference.id });
  return {
    ...row,
    mutation: mutation(row.pendingMutation),
    currentAssignment: source,
    stripeCustomerMapping: owner,
    stripeSubscriptionId,
  };
});

export type Agreement = NonNullable<Effect.Success<ReturnType<typeof readAgreement>>>;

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
  binding: SynzaStripeSubscription,
  stripeInvoiceId: string,
  role: "stripeStartInvoiceId" | "stripeReplacementInvoiceId" = "stripeStartInvoiceId",
) {
  const retained = binding[role];
  const otherRole =
    role === "stripeStartInvoiceId" ? "stripeReplacementInvoiceId" : "stripeStartInvoiceId";
  if (retained && retained !== stripeInvoiceId) return yield* new SubscriptionUnknown();
  const [claim, other] = yield* invoiceClaims(ctx, tx, stripeInvoiceId);
  if (
    other ||
    claim?.[otherRole] === stripeInvoiceId ||
    (retained ? claim?.id !== binding.id || claim[role] !== stripeInvoiceId : claim)
  )
    return yield* new SubscriptionUnknown();
});

// @lat: [[stripe#Operation identity and correlation]]
export const invoiceClaims = Effect.fnUntraced(function* (
  { tables }: StripeContext,
  tx: JazzTransaction,
  stripeInvoiceId: string,
) {
  const table = tables.synza_stripe_subscription;
  // Read both roles to detect concurrent first claims. A Jazz union can
  // still report conflicts after another client deletes a claim.
  const original = yield* tx.all(table.where({ stripeStartInvoiceId: stripeInvoiceId }).limit(2));
  const replacement = yield* tx.all(
    table.where({ stripeReplacementInvoiceId: stripeInvoiceId }).limit(2),
  );
  return [...original, ...replacement];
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
  if (status === "canceled")
    return { ...terminal(binding, instant(sub.ended_at)), subscription: sub };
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
      ? { stripePriceId: item.price.id, currency: sub.currency }
      : undefined;
  return {
    binding,
    status,
    terminated: false,
    cutoff,
    period,
    subscription: sub,
    condition: restricted
      ? "restricted"
      : status === "active"
        ? "active"
        : status === "trialing"
          ? "trial"
          : "recovering",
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
    terminated: true,
    cutoff: undefined,
    period: undefined,
    subscription: undefined,
    condition: "unknown",
    restore: undefined,
    itemFailure: undefined,
    incomplete: false,
    endedAt,
  } as const;
}
export type ObservedSubscription = Effect.Success<ReturnType<typeof observe>>;
export type Observation = ObservedSubscription | ReturnType<typeof terminal>;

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
  source: Stripe.SubscriptionSchedule | "command" | "delivery" = "command",
) {
  const key = binding.stripeSubscriptionScheduleId;
  const conflict = new SubscriptionConflict({ assignmentId: binding.currentAssignment.id });
  if (!validId(key) || id(sub.schedule) !== key) return yield* conflict;
  const schedule =
    typeof source === "string"
      ? yield* read(key, "subscriptionSchedules.retrieve", () =>
          ctx.stripe.subscriptionSchedules.retrieve(key, {}, options),
        )
      : source;
  if (schedule?.object !== "subscription_schedule" || schedule.id !== key)
    return yield* new SubscriptionUnknown();
  const owned = inspectSchedule(schedule, sub);
  if (owned) return owned;
  // @lat: [[webhookProcessing#Failure and continuation]]
  if (
    source === "delivery" &&
    matchesScheduleOwner(schedule, sub) &&
    (!Array.isArray(schedule.phases) ||
      !schedule.phases.length ||
      !schedule.phases.every(validPhase))
  )
    return yield* invalidResponse(key, "phases");
  return yield* conflict;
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

// @lat: [[webhook#Handler execution]]
export function failedRenewal<E>(
  ctx: StripeContext,
  observation: Observation,
  failure: Cause.Cause<E>,
  pendingAnchor?: Date,
) {
  return restrictAgreement(ctx, observation, pendingAnchor).pipe(
    Effect.catchCause((recovery) => Effect.failCause(Cause.combine(failure, recovery))),
    Effect.map((occurrences) => ({ outcome: "unknown", occurrences, failure }) as const),
  );
}

// @lat: [[subscription#Renewal and payment failure]]
export const restrictAgreement = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  pendingAnchor?: Date,
) {
  const { binding, status } = observation;
  const retain = pendingAnchor && !binding.replacementAnchorAt;
  const facts = independentFacts(
    binding.currentAssignment,
    observation,
    confirmedIntent(observation)?.confirmFreeId,
  );
  if (!facts) {
    // @lat: [[webhookProcessing#Concurrency and ordering]]
    // Recovery preserves source access but rules out activation from an older active read.
    if (!retain && status !== "past_due" && status !== "trialing") return;
    // No target can activate during attachment. Payment recovery still permits scheduling.
    if (status === "past_due" && binding.mutation?.action === "attach") return;
  }
  return yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const row = yield* checkAgreement(ctx, tx, binding);
      if (!facts) {
        yield* updateAgreement(ctx, tx, row, retain ? { replacementAnchorAt: pendingAnchor } : {});
        return;
      }
      const { occurrences } = yield* acceptAgreement(ctx, tx, facts);
      yield* persistAgreement(ctx, tx, observation, { pendingAnchor });
      return occurrences;
    }),
  );
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function confirmedIntent({ binding, cutoff, terminated }: Observation) {
  const pending = binding.mutation;
  if (!pending) return;
  const clear =
    terminated ||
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
  delivery: {
    readonly observation: Observation;
    readonly stripeInvoiceId: string | undefined;
    readonly withdrawnId: string | undefined;
    readonly detached: boolean;
    readonly renewalOnly: boolean;
  },
) {
  const { observation, stripeInvoiceId, withdrawnId, detached, renewalOnly } = delivery;
  const { binding, terminated, cutoff } = observation;
  const intent = confirmedIntent(observation);
  const current = yield* checkAgreement(ctx, tx, binding);
  const source = current.currentAssignment;
  const restore = !renewalOnly && observation.restore;
  if (restore) {
    const terms = yield* resolveTerms(ctx, tx, source).pipe(
      Effect.mapError((error) => (error._tag === "JazzError" ? error : new SubscriptionUnknown())),
    );
    if (
      restore.stripePriceId !== terms.price.providerPriceId ||
      restore.currency !== terms.price.currency
    )
      return yield* new SubscriptionUnknown();
  }
  const facts: AgreementFacts = {
    synzaCustomerId: source.synzaCustomerId,
    assignmentId: source.id,
    terminated,
    condition:
      restore || observation.condition === "restricted" ? observation.condition : "unknown",
    cutoff,
    confirmFreeId: intent?.confirmFreeId,
    clearChangeId: withdrawnId,
  };
  const result = yield* acceptAgreement(ctx, tx, facts);
  if (stripeInvoiceId) yield* checkInvoiceClaim(ctx, tx, current, stripeInvoiceId);
  yield* persistAgreement(ctx, tx, observation, { ...intent, stripeInvoiceId, detached });
  return result;
});

export function persistAgreement(
  ctx: StripeContext,
  tx: JazzTransaction,
  { binding: row, status, period, endedAt }: Observation,
  intent?: {
    clear?: boolean;
    stripeInvoiceId?: string | undefined;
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
    ...(intent?.stripeInvoiceId && { stripeStartInvoiceId: intent.stripeInvoiceId }),
    ...((status === "canceled" || intent?.clear) && { pendingMutation: null }),
  });
}
