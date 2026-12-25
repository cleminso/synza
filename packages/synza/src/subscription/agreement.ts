/* Accept verified lifecycle facts for the original paid assignment in the caller's transaction. */
import { DateTime, Effect, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { occurrenceIdentity } from "#api/notifications.ts";
import type { SubscriptionOccurrence } from "#api/notifications.ts";
import { isFreeVersion, resolveDefault } from "#catalog/offers.ts";
import { readSubscriptionOwner } from "#customer/read.ts";
import type { SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { activateFree, activateSelection, conflictsWithPlan } from "./activation.ts";
import { SubscriptionConflict } from "./contracts.ts";
import { recordChangeSchedule, recordClearance, recordEndSchedule } from "./intent.ts";
import { assignmentTerms, hasVersion } from "./terms.ts";
import type { VersionedSubscription } from "./terms.ts";

type Context = Pick<BillingContext, "tables" | "catalog">;

export interface AgreementEvidence {
  readonly condition: "active" | "trial" | "restricted" | "recovering" | "unknown";
  readonly cutoff: Date | null | undefined;
  readonly terminated: boolean;
}

export interface AgreementFacts {
  readonly synzaCustomerId: string;
  readonly assignmentId: string;
  readonly condition?: AgreementEvidence["condition"] | undefined;
  readonly cutoff?: Date | null | undefined;
  readonly terminated?: boolean | undefined;
  readonly confirmFreeId?: string | undefined;
  readonly withdrawFreeId?: string | undefined;
  readonly clearChangeId?: string | undefined;
}

// @lat: [[subscription#Renewal and payment failure]]
// An incomplete observation cannot extend access, restore it or withdraw a successor.
export function independentFacts(
  source: SynzaSubscription,
  evidence: AgreementEvidence,
  confirmedFreeId?: string,
): AgreementFacts | undefined {
  const { cutoff, terminated, condition } = evidence;
  const earlier = cutoff && (!source.accessEndsAt || cutoff < source.accessEndsAt);
  if (!terminated && condition !== "restricted" && !earlier) return;
  return {
    synzaCustomerId: source.synzaCustomerId,
    assignmentId: source.id,
    terminated,
    cutoff: earlier ? cutoff : undefined,
    condition: condition === "restricted" ? condition : undefined,
    confirmFreeId: terminated ? confirmedFreeId : undefined,
  };
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const acceptAgreement = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  facts: AgreementFacts,
) {
  const position = yield* readAgreement(ctx, tx, facts.synzaCustomerId, facts.assignmentId);
  if (!position) return yield* new SubscriptionConflict({ assignmentId: facts.assignmentId });
  return yield* applyAgreement(ctx, tx, facts, position, yield* DateTime.nowAsDate);
});

export const readAgreement = Effect.fnUntraced(function* (
  { tables }: Pick<Context, "tables">,
  tx: JazzTransaction,
  synzaCustomerId: string,
  assignmentId: string,
) {
  const customer = Option.getOrUndefined(
    yield* readSubscriptionOwner(tx, tables, { id: synzaCustomerId }),
  );
  if (!customer) return;
  const rows = customer.subscriptions;
  const current = rows.find((row) => row.id === assignmentId);
  const selections = rows.filter((row) => row.sourceAssignmentId === assignmentId);
  const scheduled = selections.filter((row) => row.phase === "scheduled");
  return { customer, current, selections, scheduled };
});

type Agreement = NonNullable<Effect.Success<ReturnType<typeof readAgreement>>>;

// @lat: [[allowance#Atomic acceptance]]
export const applyAgreement = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  facts: AgreementFacts,
  position: Agreement,
  now: Date,
) {
  const { tables } = ctx;
  const { current: source, customer } = position;
  const occurrences: SubscriptionOccurrence[] = [];
  const { synzaCustomerId, assignmentId } = facts;
  const conflict = new SubscriptionConflict({ assignmentId });
  if (!source) {
    const original = Option.getOrUndefined(
      yield* tx.one(
        tables.synza_subscription
          .where({ id: assignmentId, synzaCustomerId, phase: "accepted" })
          .select("endedAt", "billingInterval"),
      ),
    );
    if (original?.endedAt && original.billingInterval) return { occurrences };
  }
  if (
    !source ||
    !hasVersion(source) ||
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
  if (withdrawn) yield* tx.update(tables.synza_subscription, withdrawn.id, { phase: "closed" });

  // @lat: [[activity#Activity kinds]]
  if (cleared) {
    yield* tx.update(tables.synza_subscription, cleared.id, { phase: "closed" });
    occurrences.push(yield* recordClearance(tx, tables, customer, source, now, cleared));
  }
  if (previous && (previous !== target || (!facts.terminated && !cutoff))) {
    yield* tx.update(tables.synza_subscription, previous.id, { phase: "closed" });
  }
  if ((previous && previous !== target) || (!facts.terminated && source.accessEndsAt && !cutoff)) {
    occurrences.push(yield* recordClearance(tx, tables, customer, source, now, previous));
  }

  if (facts.terminated) {
    occurrences.push(...(yield* terminate(ctx, tx, position, source, target, now)));
    return { occurrences };
  }

  const moved = cutoff?.getTime() !== source.accessEndsAt?.getTime();
  if (cutoff && moved)
    occurrences.push(yield* recordEndSchedule(tx, tables, customer, source, now, cutoff));
  const selected = target !== previous;
  if (target && cutoff && (selected || moved)) {
    yield* tx.update(tables.synza_subscription, target.id, {
      phase: "scheduled",
      boundaryAt: cutoff,
    });
    if (selected)
      occurrences.push(
        yield* recordChangeSchedule(tx, tables, customer, source, now, target, cutoff),
      );
  }

  // @lat: [[subscription#Renewal and payment failure]]
  const stopped = source.accessEndsAt !== null && source.accessEndsAt <= now;
  const canRestore = !cutoff || cutoff > now;
  let eligibility = source.eligibility;
  const restricted = facts.condition === "restricted";
  const verified = facts.condition === "active" || facts.condition === "trial";
  if (restricted || (stopped && canRestore && !verified)) eligibility = "ineligible";
  else if (verified && canRestore) eligibility = "eligible";
  const transition = eligibility !== source.eligibility;
  if (transition && (restricted || verified)) {
    const activity = yield* tx.insert(tables.synza_activity_log, {
      synzaCustomerId,
      subscriptionId: assignmentId,
      planVersionId: source.planVersionId,
      recordedAt: now,
      kind: "subscription.eligibility_changed",
      effectiveAt: now,
      details: { previousEligibility: source.eligibility, eligibility },
    });
    occurrences.push({
      name: "subscription.eligibility_changed",
      payload: {
        ...occurrenceIdentity(activity, customer),
        assignment: assignmentTerms(source),
        previousEligibility: source.eligibility,
        eligibility,
      },
    });
  }
  if (transition || moved)
    yield* tx.update(tables.synza_subscription, assignmentId, {
      eligibility,
      accessEndsAt: cutoff,
    });
  // An unverified restriction after cutoff requires a moved or cleared End, already reported above.
  return { occurrences };
});

// @lat: [[subscription#Cancel and move to Free]]
function resolveSuccessor(
  { selections, scheduled }: Agreement,
  groupId: string | null,
  cutoff: Date | null,
  { assignmentId, clearChangeId, confirmFreeId, withdrawFreeId, terminated }: AgreementFacts,
) {
  const conflict = () => Result.fail(new SubscriptionConflict({ assignmentId }));
  const pending = selections.filter(
    (row): row is VersionedSubscription =>
      row.phase === "pending" && hasVersion(row) && isFreeVersion(row.planVersion),
  );
  if (scheduled.length > 1 || pending.length > 1) return conflict();

  const [confirmed] = scheduled;
  const paidChange = confirmed?.billingInterval ? confirmed : undefined;
  if (clearChangeId !== undefined && paidChange?.id !== clearChangeId) return conflict();

  const previous = paidChange ? undefined : confirmed;
  const candidate = pending[0];
  if (previous && (!hasVersion(previous) || !isFreeVersion(previous.planVersion)))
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

// @lat: [[subscription#Cancel and move to Free]]
const terminate = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  { customer, selections }: Agreement,
  source: VersionedSubscription,
  target: VersionedSubscription | undefined,
  now: Date,
) {
  const { tables } = ctx;
  const { planVersionId } = source;
  for (const row of selections)
    if (row.phase === "pending" && row.timing === "periodEnd" && row.billingInterval)
      yield* tx.update(tables.synza_subscription, row.id, { phase: "closed" });
  if (target) return [yield* activateSelection(ctx, tx, customer, target, now, source)];
  yield* tx.update(tables.synza_subscription, source.id, { endedAt: now });
  const activity = yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.ended",
    synzaCustomerId: source.synzaCustomerId,
    subscriptionId: source.id,
    planVersionId,
    recordedAt: now,
    effectiveAt: now,
    details: { reason: "terminated" },
  });
  const occurrences: SubscriptionOccurrence[] = [
    {
      name: "subscription.ended",
      payload: {
        ...occurrenceIdentity(activity, customer),
        assignment: assignmentTerms(source),
        endedAt: now,
        reason: "terminated",
      },
    },
  ];
  // @lat: [[customer#Free defaults]]
  const groupId = source.planVersion?.groupId;
  if (!groupId) return occurrences;
  const offer = yield* resolveDefault(tx, ctx, groupId);
  if (Option.isNone(offer)) return occurrences;
  const occupied = customer.subscriptions.some(
    (row) =>
      row !== source &&
      row.sourceAssignmentId !== source.id &&
      conflictsWithPlan(row, offer.value.planVersion),
  );
  if (!occupied) occurrences.push(yield* activateFree(ctx, tx, customer, offer.value, now));
  return occurrences;
});
