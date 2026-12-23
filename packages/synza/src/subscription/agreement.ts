/* Accept verified lifecycle facts for the original paid assignment in the caller's transaction. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { isFreeVersion, resolveDefault } from "#catalog/offers.ts";
import type { Catalog } from "#catalog/versions.ts";
import type { SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

import { activateFree, activateSelection } from "./activation.ts";
import type { ActivationTables } from "./activation.ts";
import { SubscriptionConflict } from "./start.ts";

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
  tx: JazzTransaction,
  tables: ActivationTables,
  catalog: Catalog,
  facts: AgreementFacts,
) {
  const rows = yield* assignments(tx, tables, facts.customerId);
  if (!rows) return yield* new SubscriptionConflict({ selectionId: facts.assignmentId });
  const source = rows.find((row) => row.id === facts.assignmentId);
  return yield* applyAgreement(tx, tables, catalog, facts, rows, source);
});

export const assignments = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  customerId: string,
) {
  const owner = Option.getOrUndefined(
    yield* tx.one(
      tables.synza_customer
        .where({ id: customerId })
        .select("id")
        .include({
          subscriptions: tables.synza_subscription
            .where({ endedAt: null, phase: { in: ["accepted", "scheduled", "pending"] } })
            .include({
              planVersion: tables.synza_plan_version.select(
                "id",
                "planId",
                "groupId",
                "prices",
                "priceCurrency",
              ),
            }),
        }),
    ),
  );
  return owner?.subscriptions;
});

type Assignments = NonNullable<Effect.Success<ReturnType<typeof assignments>>>;

export const applyAgreement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  catalog: Catalog,
  facts: AgreementFacts,
  rows: Assignments,
  source: Assignments[number] | undefined,
) {
  const { customerId, assignmentId, confirmFreeId, withdrawFreeId } = facts;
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
  const selections = rows.filter((row) => row.sourceAssignmentId === assignmentId);
  const scheduled = selections.filter((row) => row.phase === "scheduled");
  const pending = selections.filter(
    (row) => row.phase === "pending" && row.planVersion && isFreeVersion(row.planVersion),
  );
  const paidChange = scheduled.find((row) => row.billingInterval);
  const previous = scheduled.find((row) => !row.billingInterval);
  const candidate = pending[0];
  if (
    scheduled.length > 1 ||
    (facts.clearChangeId !== undefined && paidChange?.id !== facts.clearChangeId) ||
    pending.length > 1 ||
    (previous && (!previous.planVersion || !isFreeVersion(previous.planVersion))) ||
    [previous, candidate].some(
      (row) =>
        row && (!groupId || row.planVersion?.groupId !== groupId || row.billingInterval !== null),
    ) ||
    (confirmFreeId !== undefined &&
      (withdrawFreeId !== undefined ||
        (candidate?.id !== confirmFreeId && previous?.id !== confirmFreeId))) ||
    (withdrawFreeId !== undefined && candidate?.id !== withdrawFreeId)
  )
    return yield* conflict;

  const now = yield* DateTime.nowAsDate;
  const target = candidate && candidate.id === confirmFreeId ? candidate : previous;
  const cutoff = facts.cutoff === undefined ? source.accessEndsAt : facts.cutoff;
  if (!facts.terminated && confirmFreeId !== undefined && !cutoff) return yield* conflict;
  if (candidate && candidate !== target && (facts.terminated || withdrawFreeId === candidate.id))
    yield* tx.update(tables.synza_subscription, candidate.id, { phase: "closed" });

  const activity = {
    customerId,
    subscriptionId: assignmentId,
    planVersionId: source.planVersionId,
    recordedAt: now,
  };
  // @lat: [[activity#Activity kinds]]
  const cleared = paidChange && (facts.terminated || facts.clearChangeId === paidChange.id);
  if (cleared) {
    yield* tx.update(tables.synza_subscription, paidChange.id, { phase: "closed" });
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.intent_cleared",
      effectiveAt: now,
      details: targetDetails(paidChange),
    });
  }
  if (facts.terminated) {
    for (const row of selections)
      if (row.phase === "pending" && row.timing === "periodEnd" && row.billingInterval)
        yield* tx.update(tables.synza_subscription, row.id, { phase: "closed" });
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

  // @lat: [[subscription#Cancel and move to Free]]
  if (facts.terminated) {
    if (target) {
      yield* activateSelection(tx, tables, target, now, source);
    } else {
      yield* tx.update(tables.synza_subscription, assignmentId, { endedAt: now });
      yield* tx.insert(tables.synza_activity_log, {
        ...activity,
        kind: "subscription.ended",
        effectiveAt: now,
        details: { reason: "terminated" },
      });
      // @lat: [[customer#Free defaults]]
      if (groupId) {
        const offer = yield* resolveDefault(tx, { tables, catalog }, groupId);
        if (Option.isSome(offer)) {
          const occupied = rows.some(
            (row) =>
              row !== source &&
              row.sourceAssignmentId !== source.id &&
              (!row.planVersion ||
                row.planVersion.groupId === groupId ||
                row.planVersion.planId === offer.value.planVersion.planId),
          );
          if (!occupied) yield* activateFree(tx, tables, customerId, offer.value, now);
        }
      }
    }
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

function targetDetails(target: SynzaSubscription) {
  return { targetAssignmentId: target.id, targetPlanVersionId: target.planVersionId };
}
