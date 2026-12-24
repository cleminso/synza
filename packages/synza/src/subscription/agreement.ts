/* Accept verified lifecycle facts for the original paid assignment in the caller's transaction. */
import { DateTime, Effect, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { getTerms, isFreeVersion, resolveDefault } from "#catalog/offers.ts";
import { readSubscriptionOwner } from "#customer/read.ts";
import type { SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { activateFree, activateSelection, conflictsWithPlan } from "./activation.ts";
import type { EndRequest } from "./contracts.ts";
import { SubscriptionConflict, SubscriptionUnknown } from "./contracts.ts";
import type { SubscriptionWithVersion } from "./terms.ts";

type Context = Pick<BillingContext, "tables" | "catalog">;

export interface AgreementFacts {
  readonly customerId: string;
  readonly assignmentId: string;
  readonly eligibility?: "eligible" | "ineligible" | undefined;
  readonly cutoff?: Date | null | undefined;
  readonly terminated?: boolean | undefined;
  readonly confirmFreeId?: string | undefined;
  readonly withdrawFreeId?: string | undefined;
  readonly clearChangeId?: string | undefined;
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const acceptAgreement = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  facts: AgreementFacts,
) {
  const position = yield* readAgreement(ctx, tx, facts.customerId, facts.assignmentId);
  if (!position) return yield* new SubscriptionConflict({ selectionId: facts.assignmentId });
  return yield* applyAgreement(ctx, tx, facts, position);
});

export const readAgreement = Effect.fnUntraced(function* (
  { tables }: Pick<Context, "tables">,
  tx: JazzTransaction,
  customerId: string,
  assignmentId: string,
) {
  const owner = Option.getOrUndefined(yield* readSubscriptionOwner(tx, tables, { id: customerId }));
  if (!owner) return;
  const rows = owner.subscriptions;
  const current = rows.find((row) => row.id === assignmentId);
  const selections = rows.filter((row) => row.sourceAssignmentId === assignmentId);
  const scheduled = selections.filter((row) => row.phase === "scheduled");
  return { rows, current, selections, scheduled };
});

type Agreement = NonNullable<Effect.Success<ReturnType<typeof readAgreement>>>;

export const applyAgreement = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  facts: AgreementFacts,
  position: Agreement,
) {
  const { tables } = ctx;
  const { current: source } = position;
  const { customerId, assignmentId } = facts;
  const conflict = new SubscriptionConflict({ selectionId: assignmentId });
  if (!source) {
    const original = Option.getOrUndefined(
      yield* tx.one(
        tables.synza_subscription
          .where({ id: assignmentId, customerId, phase: "accepted" })
          .select("endedAt", "billingInterval"),
      ),
    );
    if (original?.endedAt && original.billingInterval) return { changed: undefined };
  }
  if (
    !source?.planVersion ||
    source.phase !== "accepted" ||
    !source.billingInterval ||
    !source.eligibility
  )
    return yield* conflict;

  const { groupId } = source.planVersion;
  const cutoff = facts.cutoff === undefined ? source.accessEndsAt : facts.cutoff;
  const { previous, target, withdrawn, cleared } = yield* Effect.fromResult(
    resolveSuccessor(position, groupId, cutoff, facts),
  );
  const now = yield* DateTime.nowAsDate;
  if (withdrawn) yield* tx.update(tables.synza_subscription, withdrawn.id, { phase: "closed" });

  const activity = {
    customerId,
    subscriptionId: assignmentId,
    planVersionId: source.planVersionId,
    recordedAt: now,
  };
  // @lat: [[activity#Activity kinds]]
  if (cleared) {
    yield* tx.update(tables.synza_subscription, cleared.id, { phase: "closed" });
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.intent_cleared",
      effectiveAt: now,
      details: targetDetails(cleared),
    });
  }
  if (previous && (previous !== target || (!facts.terminated && !cutoff))) {
    yield* tx.update(tables.synza_subscription, previous.id, { phase: "closed" });
  }
  if ((previous && previous !== target) || (!facts.terminated && source.accessEndsAt && !cutoff)) {
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.intent_cleared",
      effectiveAt: now,
      details: {
        cutoff: source.accessEndsAt?.toISOString() ?? null,
        ...(previous && targetDetails(previous)),
      },
    });
  }

  if (facts.terminated) {
    yield* terminate(ctx, tx, position, source, target, now);
    return { changed: customerId };
  }

  const moved = cutoff?.getTime() !== source.accessEndsAt?.getTime();
  if (cutoff && moved)
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.end_scheduled",
      effectiveAt: cutoff,
      details: { cutoff: cutoff.toISOString() },
    });
  const selected = target !== previous;
  if (target && cutoff && (selected || moved)) {
    yield* tx.update(tables.synza_subscription, target.id, {
      phase: "scheduled",
      boundaryAt: cutoff,
    });
    if (selected)
      yield* tx.insert(tables.synza_activity_log, {
        ...activity,
        kind: "subscription.change_scheduled",
        effectiveAt: cutoff,
        details: targetDetails(target),
      });
  }

  // @lat: [[subscription#Renewal and payment failure]]
  const stopped = source.accessEndsAt !== null && source.accessEndsAt <= now;
  const canRestore = !cutoff || cutoff > now;
  let eligibility = source.eligibility;
  if (facts.eligibility === "ineligible" || (stopped && canRestore && !facts.eligibility))
    eligibility = "ineligible";
  else if (facts.eligibility === "eligible" && canRestore) eligibility = "eligible";
  const transition = eligibility !== source.eligibility;
  if (transition && facts.eligibility)
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.eligibility_changed",
      effectiveAt: now,
      details: { previousEligibility: source.eligibility, eligibility },
    });
  if (transition || moved)
    yield* tx.update(tables.synza_subscription, assignmentId, {
      eligibility,
      accessEndsAt: cutoff,
    });
  return { changed: transition || moved || selected || cleared ? customerId : undefined };
});

// @lat: [[subscription#Cancel and move to Free]]
function resolveSuccessor(
  { selections, scheduled }: Agreement,
  groupId: string | null,
  cutoff: Date | null,
  { assignmentId, clearChangeId, confirmFreeId, withdrawFreeId, terminated }: AgreementFacts,
) {
  const conflict = () => Result.fail(new SubscriptionConflict({ selectionId: assignmentId }));
  const pending = selections.filter(
    (row) => row.phase === "pending" && row.planVersion && isFreeVersion(row.planVersion),
  );
  if (scheduled.length > 1 || pending.length > 1) return conflict();

  const [confirmed] = scheduled;
  const paidChange = confirmed?.billingInterval ? confirmed : undefined;
  if (clearChangeId !== undefined && paidChange?.id !== clearChangeId) return conflict();

  const previous = paidChange ? undefined : confirmed;
  const candidate = pending[0];
  if (previous && (!previous.planVersion || !isFreeVersion(previous.planVersion)))
    return conflict();
  for (const row of [previous, candidate]) {
    if (row && (!groupId || row.planVersion?.groupId !== groupId || row.billingInterval !== null))
      return conflict();
  }
  if (confirmFreeId !== undefined) {
    if (withdrawFreeId !== undefined || (!terminated && !cutoff)) return conflict();
    if (candidate?.id !== confirmFreeId && previous?.id !== confirmFreeId) return conflict();
  }
  if (withdrawFreeId !== undefined && candidate?.id !== withdrawFreeId) return conflict();

  const target = candidate && candidate.id === confirmFreeId ? candidate : previous;
  const withdrawn =
    candidate && candidate !== target && (terminated || withdrawFreeId === candidate.id)
      ? candidate
      : undefined;
  const cleared =
    paidChange && (terminated || clearChangeId === paidChange.id) ? paidChange : undefined;
  return Result.succeed({ previous, target, withdrawn, cleared });
}

function targetDetails(target: SynzaSubscription) {
  return { targetAssignmentId: target.id, targetPlanVersionId: target.planVersionId };
}

// @lat: [[subscription#Cancel and move to Free]]
const terminate = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  { rows, selections }: Agreement,
  source: SubscriptionWithVersion,
  target: SubscriptionWithVersion | undefined,
  now: Date,
) {
  const { tables } = ctx;
  const { customerId, planVersionId } = source;
  for (const row of selections)
    if (row.phase === "pending" && row.timing === "periodEnd" && row.billingInterval)
      yield* tx.update(tables.synza_subscription, row.id, { phase: "closed" });
  if (target) return yield* activateSelection(ctx, tx, target, now, source);
  yield* tx.update(tables.synza_subscription, source.id, { endedAt: now });
  yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.ended",
    customerId,
    subscriptionId: source.id,
    planVersionId,
    recordedAt: now,
    effectiveAt: now,
    details: { reason: "terminated" },
  });
  // @lat: [[customer#Free defaults]]
  const groupId = source.planVersion?.groupId;
  if (!groupId) return;
  const offer = yield* resolveDefault(tx, ctx, groupId);
  if (Option.isNone(offer)) return;
  const occupied = rows.some(
    (row) =>
      row !== source &&
      row.sourceAssignmentId !== source.id &&
      conflictsWithPlan(row, offer.value.planVersion),
  );
  if (!occupied) yield* activateFree(ctx, tx, customerId, offer.value, now);
});

// @lat: [[subscription#Subscription command decisions]]
export const admitEnd = Effect.fnUntraced(function* (
  request: EndRequest,
  source: SynzaSubscription | undefined,
  unresolved: EndRequest["action"] | undefined,
) {
  if (
    !source ||
    source.id !== request.assignmentId ||
    source.customerId !== request.customerId ||
    source.phase !== "accepted" ||
    source.endedAt ||
    !source.billingInterval ||
    (request.action === "resume" && request.freeVersionId)
  )
    return yield* new SubscriptionConflict({ selectionId: request.assignmentId });
  if (unresolved && unresolved !== request.action) return yield* new SubscriptionUnknown();
  if (
    request.action === "resume" &&
    !source.accessEndsAt &&
    !request.scheduledChangeId &&
    !unresolved
  )
    return "noop" as const;
  return "verify" as const;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
// The provider has already read this assignment in the reservation transaction.
export const reserveEnd = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  request: EndRequest,
  source: SynzaSubscription | undefined,
) {
  if ((yield* admitEnd(request, source, undefined)) === "noop")
    return yield* new SubscriptionUnknown();
  const { freeVersionId, scheduledChangeId, customerId, assignmentId } = request;
  if (!freeVersionId) return;
  const position = yield* endAssignments(ctx, tx, request);
  const { current } = position;
  if (current.accessEndsAt && current.accessEndsAt <= (yield* DateTime.nowAsDate))
    return yield* new SubscriptionConflict({ selectionId: assignmentId });
  const target = yield* selectFree(ctx, tx, position, freeVersionId, scheduledChangeId);
  // A refusal releases only a selection created for this dispatch.
  const withdrawOnRefusal: AgreementFacts | undefined =
    target.phase === "pending"
      ? { customerId, assignmentId, withdrawFreeId: target.id }
      : undefined;
  return { selectionId: target.id, withdrawOnRefusal };
});

const endAssignments = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  { customerId, assignmentId }: EndRequest,
) {
  const position = yield* readAgreement(ctx, tx, customerId, assignmentId);
  const current = position?.current;
  if (!position || !current?.billingInterval || current.phase !== "accepted")
    return yield* new SubscriptionUnknown();
  return { ...position, current };
});

// @lat: [[subscription#Cancel and move to Free]]
const selectFree = Effect.fnUntraced(function* (
  { tables }: Pick<Context, "tables">,
  tx: JazzTransaction,
  { current: source, selections: rows }: Effect.Success<ReturnType<typeof endAssignments>>,
  freeVersionId: string,
  scheduledChangeId?: string,
) {
  const conflict = new SubscriptionConflict({ selectionId: source.id });
  const selections = rows.filter((row) => row.id !== scheduledChangeId);
  if (selections.some((s) => s.billingInterval || s.phase === "pending")) return yield* conflict;
  const same = selections.find((s) => s.planVersionId === freeVersionId);
  const version =
    same?.planVersion ?? Option.getOrUndefined(yield* getTerms(tx, tables, freeVersionId));
  if (
    !version?.groupId ||
    !isFreeVersion(version) ||
    version.groupId !== source.planVersion?.groupId
  )
    return yield* conflict;
  if (same) return same;
  const target = yield* tx.insert(tables.synza_subscription, {
    customerId: source.customerId,
    sourceAssignmentId: source.id,
    planVersionId: freeVersionId,
    phase: "pending",
    timing: "periodEnd",
  });
  return { ...target, planVersion: version };
});

// @lat: [[subscription#Cancel and move to Free]]
export const acceptEnd = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  request: EndRequest,
  evidence: {
    readonly cutoff: Date | null | undefined;
    readonly terminated?: boolean;
    readonly eligibility?: "ineligible" | undefined;
    readonly confirmFreeId?: string | undefined;
  },
) {
  const position = yield* endAssignments(ctx, tx, request);
  const { selections, current } = position;
  const { action, freeVersionId, scheduledChangeId } = request;
  const { cutoff, terminated, confirmFreeId } = evidence;
  let outcome: "terminated" | "unknown" | "accepted" | "scheduled" | "refused";
  let target: SubscriptionWithVersion | undefined;
  if (terminated) outcome = "terminated";
  else if (cutoff === undefined || (action === "cancel") !== (cutoff !== null)) outcome = "unknown";
  else if (!cutoff) outcome = "accepted";
  else if (!freeVersionId) outcome = "scheduled";
  else if (confirmFreeId) {
    const reserved = selections.find((row) => row.id === confirmFreeId);
    if (reserved?.planVersionId !== freeVersionId) return yield* new SubscriptionUnknown();
    outcome = "scheduled";
  } else {
    const now = yield* DateTime.nowAsDate;
    if (cutoff <= now || (current.accessEndsAt && current.accessEndsAt <= now)) outcome = "refused";
    else {
      target = yield* selectFree(ctx, tx, position, freeVersionId, scheduledChangeId);
      outcome = "scheduled";
    }
  }
  // @lat: [[subscription#Resume]]
  // Clearance alone is not evidence of restored eligibility.
  const facts: AgreementFacts = {
    customerId: request.customerId,
    assignmentId: request.assignmentId,
    cutoff: evidence.cutoff,
    terminated: evidence.terminated,
    eligibility: evidence.eligibility,
    confirmFreeId: target?.id ?? evidence.confirmFreeId,
    clearChangeId:
      outcome === "scheduled" || outcome === "accepted" ? request.scheduledChangeId : undefined,
  };
  if (target?.phase === "pending") selections.push(target);
  const accepted = yield* applyAgreement(ctx, tx, facts, position);
  return { ...accepted, outcome };
});
