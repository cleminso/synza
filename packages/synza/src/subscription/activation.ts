/* Accept assignment changes with their accounting and Activity. */
import { Data, DateTime, Effect, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { selectFreeDefaults, selectFreeOffer } from "#catalog/selection.ts";
import type { Offer } from "#catalog/selection.ts";
import type { Catalog } from "#catalog/versions.ts";
import { firstResetAt } from "#entitlement/period.ts";
import type { InvalidAllowancePeriod } from "#entitlement/period.ts";
import type {
  app,
  SynzaSubscription,
  SynzaSubscriptionEligibility,
  SynzaPlanFeature,
} from "#jazz/bindings/jazz.generated.ts";
import type { Agreement, RenewalEvidence } from "#provider.ts";

import { occupiesPlanOrGroup, readCommitments } from "./read.ts";
import type { InvalidCommitment } from "./read.ts";

// @lat: [[customer#Free defaults]]
export const activateDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  catalog: Catalog,
  customerId: string,
  activatedAt: Date,
  explicit?: Offer,
) {
  const offers = yield* selectFreeDefaults(tx, tables, catalog, explicit);
  const defaults = new Map<string | null, string>();
  for (const offer of offers) {
    const id = yield* activateFree(tx, tables, customerId, activatedAt, offer);
    defaults.set(offer.planVersion.groupId, id);
  }
  return defaults;
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const activateFree = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  customerId: string,
  activatedAt: Date,
  { planVersion, inclusions }: Offer,
  source?: SynzaSubscription,
) {
  const assignment = yield* tx.insert(tables.synza_subscription, {
    customerId,
    planVersionId: planVersion.id,
    phase: "accepted",
    activatedAt,
    eligibility: "eligible",
  });
  yield* grant(tx, tables, assignment, activatedAt, inclusions, source);
  return assignment.id;
});

type StartEvidence =
  | { readonly status: "pending" | "open" | "closed" }
  | { readonly status: "settled"; readonly cutoff: Date | null; readonly eligible: boolean };
type StartDecision = "accepted" | "activated" | "closed" | "open" | "pending" | "restricted";

// @lat: [[subscription#New subscriptions#Activation]]
export const acceptStart: (
  tx: JazzTransaction,
  tables: typeof app,
  target: SynzaSubscription,
  evidence: StartEvidence,
) => Effect.Effect<
  StartDecision,
  JazzError | SubscriptionConflict | InvalidAllowancePeriod | UnresolvedSubscription
> = Effect.fnUntraced(function* (tx, tables, target, evidence) {
  if (target.endedAt || target.phase === "scheduled")
    return yield* new UnresolvedSubscription({ selectionId: target.id });

  if (target.phase === "accepted") {
    if (
      evidence.status === "closed" ||
      (evidence.status === "settled" &&
        (!evidence.eligible || evidence.cutoff?.getTime() !== target.accessEndsAt?.getTime()))
    )
      return yield* new UnresolvedSubscription({ selectionId: target.id });

    return "accepted" as const;
  }

  if (target.phase === "closed") {
    if (evidence.status === "settled")
      return yield* new UnresolvedSubscription({ selectionId: target.id });
    return "closed" as const;
  }
  if (evidence.status === "closed")
    yield* tx.update(tables.synza_subscription, target.id, { phase: "closed" });
  if (evidence.status !== "settled") return evidence.status;
  if (!evidence.eligible) return "restricted" as const;
  const { cutoff } = evidence;
  const activatedAt = yield* DateTime.nowAsDate;
  if (target.activatedAt || target.accessEndsAt || (cutoff && cutoff <= activatedAt))
    return yield* new SubscriptionConflict({ selectionId: target.id });
  // Admission reserves the Plan and Group until this selection activates or closes.
  const source = target.sourceAssignmentId
    ? Option.getOrUndefined(
        yield* tx.one(
          tables.synza_subscription.where({
            id: target.sourceAssignmentId,
            customerId: target.customerId,
            phase: "accepted",
            endedAt: null,
          }),
        ),
      )
    : undefined;
  if (target.sourceAssignmentId && (!source || source.billingInterval || source.accessEndsAt))
    return yield* new SubscriptionConflict({ selectionId: target.id });
  yield* activateSelection(tx, tables, target, activatedAt, { accessEndsAt: cutoff }, source);
  return "activated" as const;
});

class SubscriptionConflict extends Data.TaggedError("SubscriptionConflict")<{
  selectionId: string;
}> {}
class UnresolvedSubscription extends Data.TaggedError("UnresolvedSubscription")<{
  selectionId: string;
  cause?: InvalidCommitment;
}> {}

export interface ReplacementTerms {
  readonly planId: string;
  readonly planVersionId: string;
  readonly interval: "month" | "year";
  readonly intervalCount: number;
  readonly priceId: string;
  readonly sameCycle: boolean;
  readonly timing: "immediate" | "periodEnd";
}

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const reserveReplacement: (
  tx: JazzTransaction,
  tables: typeof app,
  source: PaidAssignment,
  terms: ReplacementTerms,
  boundaryAt?: Date,
) => Effect.Effect<SynzaSubscription, JazzError | SubscriptionConflict | UnresolvedSubscription> =
  Effect.fnUntraced(function* (tx, tables, source, terms, boundaryAt) {
    const group = source.planVersion?.groupId;
    // @lat: [[subscription#Change the billing cycle]]
    const cycleOnly = source.planVersionId === terms.planVersionId;
    if (cycleOnly ? terms.timing !== "periodEnd" || terms.sameCycle : !group)
      return yield* new SubscriptionConflict({ selectionId: source.id });

    const others = yield* readCommitments(tx, tables, source.customerId, source.id).pipe(
      Effect.catchTag(
        "InvalidCommitment",
        (cause) => new UnresolvedSubscription({ selectionId: source.id, cause }),
      ),
    );
    if (
      source.endedAt ||
      source.accessEndsAt ||
      others.some(
        (row) =>
          row.sourceAssignmentId === source.id ||
          occupiesPlanOrGroup(row, terms.planId, group ?? null),
      )
    )
      return yield* new SubscriptionConflict({ selectionId: source.id });
    return yield* tx.insert(tables.synza_subscription, {
      customerId: source.customerId,
      sourceAssignmentId: source.id,
      planVersionId: terms.planVersionId,
      timing: terms.timing,
      ...(boundaryAt && { boundaryAt }),
      phase: "pending",
      billingInterval: terms.interval,
      billingIntervalCount: terms.intervalCount,
    });
  });

type EligibilityDecision = SynzaSubscriptionEligibility | "preserve";
type Assessment = ReturnType<typeof assessEligibility>;
type LifecycleEvidence = {
  eligibility: EligibilityDecision;
  change: "applied" | "closed" | "scheduled" | "waiting" | "pending" | undefined;
  pendingSelectionId: string | undefined;
  completed: boolean;
};

// @lat: [[subscription#Renewal and payment failure]]
export const acceptLifecycle: (
  tx: JazzTransaction,
  tables: typeof app,
  assignment: SynzaSubscription,
  target: SynzaSubscription | null,
  assessment: Assessment,
  evidence: LifecycleEvidence,
) => Effect.Effect<
  {
    changed: string | undefined;
    confirmed?: boolean;
    successorId?: string;
    completion?: "applied" | "closed";
  },
  JazzError | SubscriptionConflict | InvalidAllowancePeriod
> = Effect.fnUntraced(function* (tx, tables, assignment, target, assessment, evidence) {
  const { eligibility, change } = evidence;
  const successorId =
    change === "applied" && target && target.planVersionId !== assignment.planVersionId
      ? target.id
      : undefined;
  // Target terms alone cannot restore the source.
  const preserve = eligibility === "eligible" && (successorId || change === "waiting");
  const freeScheduled = yield* syncFreeSelection(tx, tables, assignment, assessment, evidence);
  const eligibilityChanged = yield* acceptEligibility(
    tx,
    tables,
    assignment,
    assessment,
    preserve ? "preserve" : eligibility,
  );
  const changed = freeScheduled || eligibilityChanged ? assignment.customerId : undefined;
  if (!target || !change || change === "pending") return { changed };

  if (change === "closed") {
    if (target.timing === "periodEnd") {
      yield* acceptSchedule(tx, tables, assignment, target, "clear");
      return { changed: assignment.customerId, completion: change };
    }
    yield* tx.update(tables.synza_subscription, target.id, { phase: "closed" });
    return { changed, completion: change };
  }

  // A signed configuration receipt can arrive after the phase has already started.
  const confirming = target.timing === "periodEnd" && target.phase === "pending";
  if (confirming)
    yield* acceptSchedule(tx, tables, assignment, target, { boundaryAt: target.boundaryAt });
  if (change !== "applied")
    return { changed: confirming ? assignment.customerId : changed, confirmed: confirming };

  yield* acceptReplacement(
    tx,
    tables,
    assignment,
    confirming ? { ...target, phase: "scheduled" } : target,
    assessment,
    !!successorId,
  );
  return { changed: assignment.customerId, confirmed: confirming, successorId, completion: change };
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
const acceptReplacement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  source: SynzaSubscription,
  target: SynzaSubscription,
  assessment: Assessment,
  replacing: boolean,
) {
  const { recordedAt: activatedAt, cutoff } = assessment;
  if (
    source.endedAt ||
    target.customerId !== source.customerId ||
    target.sourceAssignmentId !== source.id ||
    !(
      (target.phase === "pending" && target.timing === "immediate") ||
      (target.phase === "scheduled" &&
        target.timing === "periodEnd" &&
        target.boundaryAt &&
        target.boundaryAt <= activatedAt)
    ) ||
    target.activatedAt ||
    target.endedAt ||
    (cutoff && cutoff <= activatedAt)
  )
    return yield* new SubscriptionConflict({ selectionId: target.id });

  // @lat: [[subscription#Change the billing cycle]]
  if (!replacing) {
    if (target.timing !== "periodEnd" || !target.billingInterval || !target.billingIntervalCount)
      return yield* new SubscriptionConflict({ selectionId: target.id });

    yield* tx.update(tables.synza_subscription, source.id, {
      billingInterval: target.billingInterval,
      billingIntervalCount: target.billingIntervalCount,
    });
    yield* tx.update(tables.synza_subscription, target.id, { phase: "closed" });
    // The selection identifies this occurrence even if the same cycle is selected again.
    yield* tx.insert(
      tables.synza_activity_log,
      {
        kind: "subscription.cycle_changed",
        customerId: source.customerId,
        subscriptionId: source.id,
        planVersionId: source.planVersionId,
        effectiveAt: target.boundaryAt,
        recordedAt: activatedAt,
        details: {
          previous: {
            interval: source.billingInterval,
            intervalCount: source.billingIntervalCount,
          },
          applied: {
            interval: target.billingInterval,
            intervalCount: target.billingIntervalCount,
          },
        },
      },
      { id: target.id },
    );
    return;
  }

  yield* activateSelection(tx, tables, target, activatedAt, { accessEndsAt: cutoff }, source);
});

type EligibilityTables = Pick<
  typeof app,
  "synza_subscription" | "synza_activity_log" | "synza_plan_version"
>;

// @lat: [[subscription#Subscription command decisions]]
const acceptSchedule: (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: SynzaSubscription,
  target: SynzaSubscription,
  action: "clear" | { boundaryAt: Date | null },
) => Effect.Effect<void, JazzError | SubscriptionConflict> = Effect.fnUntraced(
  function* (tx, tables, source, target, action) {
    const confirmed = action !== "clear";
    const boundaryAt = confirmed ? action.boundaryAt : target.boundaryAt;
    if (
      !boundaryAt ||
      target.timing !== "periodEnd" ||
      target.sourceAssignmentId !== source.id ||
      target.customerId !== source.customerId ||
      target.phase !== (confirmed ? "pending" : "scheduled")
    )
      return yield* new SubscriptionConflict({ selectionId: target.id });
    yield* tx.update(tables.synza_subscription, target.id, {
      phase: confirmed ? "scheduled" : "closed",
      ...(boundaryAt !== target.boundaryAt && { boundaryAt }),
    });
    if (confirmed) return yield* recordChange(tx, tables, source, target, boundaryAt);
    const recordedAt = yield* DateTime.nowAsDate;
    yield* tx.insert(tables.synza_activity_log, {
      kind: "subscription.intent_cleared",
      customerId: source.customerId,
      subscriptionId: source.id,
      planVersionId: source.planVersionId,
      recordedAt,
      effectiveAt: recordedAt,
      details: {
        intent: "change",
        targetSubscriptionId: target.id,
        boundaryAt: boundaryAt.toISOString(),
      },
    });
  },
);

// @lat: [[subscription#Renewal and payment failure]]
export function assessEligibility(
  assignment: Pick<SynzaSubscription, "accessEndsAt" | "eligibility">,
  observedCutoff: Date | null | undefined,
  recordedAt: Date,
) {
  const previous = assignment.accessEndsAt;
  const cutoff = observedCutoff === undefined ? previous : observedCutoff;
  return {
    recordedAt,
    cutoff,
    cutoffChanged: previous?.getTime() !== cutoff?.getTime(),
    blocked: cutoff !== null && cutoff <= recordedAt,
    requiresRestorationEvidence:
      assignment.eligibility === "ineligible" || (previous !== null && previous <= recordedAt),
  };
}

// @lat: [[subscription#Resume]]
function nextEligibility(
  previous: SynzaSubscriptionEligibility | null,
  { blocked, requiresRestorationEvidence }: Assessment,
  decision: EligibilityDecision,
) {
  if (decision === "ineligible") return "ineligible";
  if (blocked) return previous;
  if (decision === "eligible") return "eligible";
  // Removing an effective cutoff must not expose a previously eligible balance.
  return requiresRestorationEvidence ? "ineligible" : previous;
}

const acceptEligibility = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  assignment: SynzaSubscription,
  assessment: Assessment,
  decision: EligibilityDecision,
) {
  const {
    id: subscriptionId,
    customerId,
    planVersionId,
    eligibility: previousEligibility,
  } = assignment;
  const previous = assignment.accessEndsAt;
  const { cutoff, cutoffChanged, recordedAt } = assessment;
  const eligibility = nextEligibility(previousEligibility, assessment, decision);
  const transition = eligibility !== previousEligibility;
  if (!cutoffChanged && !transition) return false;

  yield* tx.update(tables.synza_subscription, subscriptionId, {
    ...(transition && { eligibility }),
    ...(cutoffChanged && { accessEndsAt: cutoff }),
  });

  if (cutoffChanged) {
    yield* tx.insert(tables.synza_activity_log, {
      kind: cutoff ? "subscription.end_scheduled" : "subscription.intent_cleared",
      customerId,
      subscriptionId,
      planVersionId,
      recordedAt,
      effectiveAt: recordedAt,
      details: { intent: "end", boundaryAt: (cutoff ?? previous)?.toISOString() },
    });
  }

  if (!transition) return true;
  // @lat: [[activity#Activity kinds]]
  yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.eligibility_changed",
    customerId,
    subscriptionId,
    planVersionId,
    recordedAt,
    effectiveAt: recordedAt,
    details: { previousEligibility, eligibility },
  });
  return true;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const checkRenewalIdentity = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  agreement: Agreement,
  pendingSelectionId: string | undefined,
) {
  const { assignmentId, customerId, selection } = agreement;
  const { current } = selection;
  if (current?.phase === "pending" && current.id !== pendingSelectionId)
    return yield* new UnresolvedSubscription({ selectionId: current.id });

  // The original request may still be unresolved after its selection was cleared.
  if (pendingSelectionId && pendingSelectionId !== current?.id) {
    const closed = yield* tx.one(
      tables.synza_subscription
        .where({
          id: pendingSelectionId,
          customerId,
          sourceAssignmentId: assignmentId,
          phase: "closed",
        })
        .select("id"),
    );
    if (Option.isNone(closed))
      return yield* new UnresolvedSubscription({ selectionId: pendingSelectionId });
  }
  return { canReplay: !selection.requestedVersionId || current?.phase === "pending" };
});

// @lat: [[subscription#Cancel and move to Free]]
export const reserveEndSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: PaidAssignment,
  agreement: Agreement,
) {
  const { selection } = agreement;
  if (!selection.requestedVersionId) return;
  const target = yield* selectNextPlan(tx, tables, source, selection.requestedVersionId, null);
  return target.id;
});

// @lat: [[subscription#Cancel and move to Free]]
export const acceptConfirmedEnd = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: PaidAssignment,
  agreement: Agreement,
  cutoff: Date,
  changed: string | undefined,
): Effect.fn.Return<RenewalEvidence, JazzError | InvalidCommitment | SubscriptionConflict> {
  const { selection } = agreement;
  if (!selection.requestedVersionId || selection.current) return { changed, outcome: "end" };
  if (cutoff <= (yield* DateTime.nowAsDate)) return { changed, outcome: "refused" };
  yield* selectNextPlan(tx, tables, source, selection.requestedVersionId, cutoff);
  return { changed: source.customerId, outcome: "end" };
});

const selectNextPlan: (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: PaidAssignment,
  planVersionId: string,
  boundaryAt: Date | null,
) => Effect.Effect<SynzaSubscription, JazzError | InvalidCommitment | SubscriptionConflict> =
  Effect.fnUntraced(function* (tx, tables, source, planVersionId, boundaryAt) {
    const { customerId, id } = source;
    const group = source.planVersion?.groupId;
    const target = Option.getOrUndefined(
      yield* tx.one(tables.synza_plan_version.where({ id: planVersionId })),
    );
    if (
      !group ||
      !target ||
      target.groupId !== group ||
      target.prices !== null ||
      target.priceCurrency !== null
    )
      return yield* new SubscriptionConflict({ selectionId: id });
    const selections = yield* readCommitments(tx, tables, customerId, id);
    if (
      selections.some((row) => {
        if (row.sourceAssignmentId !== id) return occupiesPlanOrGroup(row, target.planId, group);
        if (
          row.planVersion.prices !== null &&
          row.timing === "periodEnd" &&
          row.phase === "scheduled" &&
          !source.accessEndsAt
        )
          return false;
        // A newly verified clearance closes this schedule in the same transaction.
        return !(
          boundaryAt === null &&
          source.accessEndsAt &&
          row.phase === "scheduled" &&
          row.planVersionId === planVersionId
        );
      })
    )
      return yield* new SubscriptionConflict({ selectionId: id });
    const selection = yield* tx.insert(tables.synza_subscription, {
      customerId,
      planVersionId,
      sourceAssignmentId: id,
      phase: boundaryAt ? "scheduled" : "pending",
      boundaryAt,
      timing: "periodEnd",
    });
    if (boundaryAt) yield* recordChange(tx, tables, source, selection, boundaryAt);
    return selection;
  });

// @lat: [[activity#Activity kinds]]
const recordChange = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: SynzaSubscription,
  target: SynzaSubscription,
  boundaryAt: Date,
) {
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.change_scheduled",
    customerId: source.customerId,
    subscriptionId: source.id,
    planVersionId: target.planVersionId,
    recordedAt,
    effectiveAt: recordedAt,
    // @lat: [[activity#Retention and deletion]]
    details: {
      targetSubscriptionId: target.id,
      boundaryAt: boundaryAt.toISOString(),
      ...(source.planVersionId === target.planVersionId && {
        interval: target.billingInterval,
        intervalCount: target.billingIntervalCount,
      }),
    },
  });
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const confirmRenewalSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: SynzaSubscription,
  agreement: Agreement,
  id: string | undefined,
) {
  const planVersionId = agreement.selection.requestedVersionId;
  if (!planVersionId) return true;
  if (!id) return false;
  const selection = yield* tx.one(
    tables.synza_subscription
      .where({
        id,
        sourceAssignmentId: source.id,
        customerId: source.customerId,
        planVersionId,
        phase: "scheduled",
        endedAt: null,
      })
      .select("id"),
  );
  return Option.isSome(selection);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
// A late refusal must not detach a replacement that another acceptance already confirmed.
export const closePendingSelection: (
  tx: JazzTransaction,
  tables: EligibilityTables,
  sourceId: string,
  id: string,
) => Effect.Effect<boolean, JazzError> = Effect.fnUntraced(function* (tx, tables, sourceId, id) {
  const pending = yield* tx.one(
    tables.synza_subscription
      .where({
        id,
        sourceAssignmentId: sourceId,
        phase: "pending",
        endedAt: null,
      })
      .select("id"),
  );
  if (Option.isNone(pending)) return false;
  yield* tx.update(tables.synza_subscription, id, { phase: "closed" });
  return true;
});

// @lat: [[subscription#Cancel and move to Free]]
const syncFreeSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: EligibilityTables,
  source: SynzaSubscription,
  { cutoff, cutoffChanged }: Assessment,
  { pendingSelectionId, completed }: LifecycleEvidence,
) {
  const updateBoundary =
    (source.accessEndsAt && cutoffChanged) || (pendingSelectionId && (cutoff || completed));
  if (!updateBoundary) return false;
  const targets = yield* tx.all(
    tables.synza_subscription
      .where({
        sourceAssignmentId: source.id,
        customerId: source.customerId,
        phase: { in: ["scheduled", "pending"] },
        endedAt: null,
      })
      .include({ planVersion: tables.synza_plan_version.select("prices", "priceCurrency") }),
  );
  let scheduled = false;
  for (const target of targets) {
    if (target.planVersion?.prices !== null || target.planVersion.priceCurrency !== null) continue;
    if (target.phase === "pending" && target.id !== pendingSelectionId) continue;
    if (!cutoff) {
      yield* tx.update(tables.synza_subscription, target.id, { phase: "closed" });
      continue;
    }
    if (target.phase === "pending") {
      yield* acceptSchedule(tx, tables, source, target, { boundaryAt: cutoff });
      scheduled = true;
      continue;
    }
    if (target.boundaryAt?.getTime() !== cutoff.getTime())
      yield* tx.update(tables.synza_subscription, target.id, { boundaryAt: cutoff });
  }
  return scheduled;
});

type PaidAssignment = SynzaSubscription & { planVersion: { groupId: string | null } | null };

// @lat: [[subscription#Cancel and move to Free]]
export const acceptTermination: (
  tx: JazzTransaction,
  tables: typeof app,
  catalog: Catalog,
  source: PaidAssignment,
  providerEnd: Date | null,
  pendingSelectionId?: string,
  replacementId?: string,
) => Effect.Effect<void, JazzError | InvalidAllowancePeriod | UnresolvedSubscription> =
  Effect.fnUntraced(
    function* (tx, tables, catalog, source, providerEnd, pendingSelectionId, replacementId) {
      if (!source.planVersion) return yield* new UnresolvedSubscription({ selectionId: source.id });
      const { customerId, id: subscriptionId, planVersionId } = source;
      const { groupId } = source.planVersion;
      if (replacementId)
        yield* tx.update(tables.synza_subscription, replacementId, { phase: "closed" });
      const now = yield* DateTime.nowAsDate;
      const commitments = groupId
        ? yield* readCommitments(tx, tables, customerId, subscriptionId).pipe(
            Effect.catchTag(
              "InvalidCommitment",
              (cause) => new UnresolvedSubscription({ selectionId: subscriptionId, cause }),
            ),
          )
        : [];
      // Termination can win the race with End confirmation. Only a confirmed target replaces paid.
      const pending = commitments.find(
        (row) =>
          row.id === pendingSelectionId &&
          row.sourceAssignmentId === source.id &&
          row.phase === "pending" &&
          row.planVersion.prices === null,
      );
      if (pending) yield* tx.update(tables.synza_subscription, pending.id, { phase: "closed" });
      const selected = commitments.filter(
        (row) =>
          row.sourceAssignmentId === source.id &&
          row.phase === "scheduled" &&
          row.planVersion.prices === null,
      );
      const [target] = selected;
      const occupied = (planId: string) =>
        commitments.some(
          (row) => row !== pending && row !== target && occupiesPlanOrGroup(row, planId, groupId),
        );

      // A captured Free selection is the replacement itself, not a request for a new offer.
      if (
        target &&
        selected.length === 1 &&
        target.planVersion.groupId === groupId &&
        target.billingInterval === null &&
        target.billingIntervalCount === null &&
        target.planVersion.priceCurrency === null &&
        !target.activatedAt &&
        !target.accessEndsAt &&
        target.boundaryAt &&
        source.accessEndsAt?.getTime() === target.boundaryAt.getTime() &&
        !occupied(target.planVersion.planId)
      ) {
        yield* activateSelection(tx, tables, target, now, { boundaryAt: null }, source);
        return;
      }

      for (const selection of selected)
        yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });

      yield* tx.update(tables.synza_subscription, source.id, { endedAt: now });
      // @lat: [[activity#Activity kinds]]
      yield* tx.insert(tables.synza_activity_log, {
        kind: "subscription.ended",
        customerId,
        subscriptionId,
        planVersionId,
        recordedAt: now,
        effectiveAt: providerEnd,
        details: { reason: "canceled" },
      });
      if (target || !groupId) return;

      // @lat: [[customer#Free defaults]]
      const entry = catalog.entries.find(({ plan }) => plan.default && plan.group === groupId);
      if (!entry || occupied(entry.plan.id)) return;
      const offer = yield* selectFreeOffer(tx, tables, entry);
      if (offer) yield* activateFree(tx, tables, customerId, now, offer);
    },
  );

// @lat: [[subscription#New subscriptions#Activation]]
const activateSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  target: SynzaSubscription,
  activatedAt: Date,
  boundary: { accessEndsAt: Date | null } | { boundaryAt: null },
  source?: SynzaSubscription,
) {
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: target.planVersionId }),
  );
  yield* tx.update(tables.synza_subscription, target.id, {
    phase: "accepted",
    activatedAt,
    eligibility: "eligible",
    ...boundary,
  });
  yield* grant(tx, tables, target, activatedAt, inclusions, source);
});

const grant = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  assignment: SynzaSubscription,
  activatedAt: Date,
  inclusions: readonly SynzaPlanFeature[],
  source?: SynzaSubscription,
) {
  const {
    id: subscriptionId,
    customerId,
    planVersionId,
    billingInterval,
    billingIntervalCount,
  } = assignment;
  if (source) yield* tx.update(tables.synza_subscription, source.id, { endedAt: activatedAt });
  // @lat: [[entitlement#Grant allocations]]
  for (const { featureId, limit, resetInterval } of inclusions) {
    const nextResetAt = resetInterval
      ? yield* Effect.fromResult(firstResetAt(activatedAt, resetInterval))
      : null;
    yield* tx.insert(tables.synza_entitlement, {
      customerId,
      subscriptionId,
      featureId,
      limit,
      balance: limit,
      nextResetAt,
    });
  }
  // @lat: [[activity#Activity kinds]]
  yield* tx.insert(tables.synza_activity_log, {
    kind: source ? "subscription.replaced" : "subscription.activated",
    customerId,
    subscriptionId,
    planVersionId,
    recordedAt: activatedAt,
    effectiveAt: activatedAt,
    details: {
      ...(source && { sourceAssignmentId: source.id, sourcePlanVersionId: source.planVersionId }),
      ...(billingInterval && { interval: billingInterval, intervalCount: billingIntervalCount }),
    },
  });
});
