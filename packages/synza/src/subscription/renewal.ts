/* Reconcile outstanding commitments before changing renewal of the authorized assignment. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { isFreeVersion, readPlanVersion } from "#catalog/offers.ts";
import type { SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { acceptAgreement, applyAgreement, independentFacts, readAgreement } from "./agreement.ts";
import type { AgreementEvidence, AgreementFacts } from "./agreement.ts";
import { acceptChange } from "./change.ts";
import type { ReplacementResult, ScheduledChange } from "./change.ts";
import type { EndRequest } from "./contracts.ts";
import { SubscriptionConflict, SubscriptionUnknown } from "./contracts.ts";
import type { SubscriptionWithVersion } from "./terms.ts";

type Context = Pick<BillingContext, "tables" | "catalog">;

// @lat: [[subscription#Subscription command decisions]]
export const admitEnd = Effect.fnUntraced(function* (
  request: EndRequest,
  source: SynzaSubscription | undefined,
  unresolved: EndRequest["action"] | "schedule" | "unknown" | undefined,
) {
  if (
    !source ||
    source.id !== request.source.id ||
    source.synzaCustomerId !== request.source.synzaCustomerId ||
    source.phase !== "accepted" ||
    source.endedAt ||
    !source.billingInterval ||
    (request.action === "resume" && request.freeVersionId)
  )
    return yield* new SubscriptionConflict({ assignmentId: request.source.id });
  if (unresolved === "schedule" && request.action === "cancel" && !request.freeVersionId)
    return "verify" as const;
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
// An applied immediate upgrade changes the authorized source. A closed attempt does not.
export function endAfterUpgrade(
  request: EndRequest,
  replacement: ReplacementResult,
  { cutoff }: AgreementEvidence,
  unresolved: boolean,
) {
  switch (replacement.outcome) {
    case "activated":
    case "alreadyActive":
      return "refused";
    case "closed":
      if (unresolved || cutoff === undefined) return "unknown";
      if (!matchesEnd(request, cutoff)) return "proceed";
      return cutoff ? "scheduled" : "accepted";
    case "pending":
    case "unknown":
      return "unknown";
  }
}

function matchesEnd(request: EndRequest, cutoff: Date | null) {
  return (request.action === "cancel") === (cutoff !== null);
}

// @lat: [[subscription#Scheduled activation]]
// Check the effect against verified terms, not merely the original local intent.
export function reconcileEnd(
  request: EndRequest,
  source: SynzaSubscription,
  evidence: AgreementEvidence,
  applied: boolean,
  renewalVerified: boolean,
  pending: { readonly clear: boolean } | undefined,
) {
  if (
    applied &&
    (request.freeVersionId || (request.action === "resume" && !source.accessEndsAt && !pending))
  )
    return "refused";
  // An inconclusive retry must not supersede the original response.
  if (
    pending &&
    !pending.clear &&
    !applied &&
    evidence.condition !== "restricted" &&
    evidence.cutoff?.getTime() === source.accessEndsAt?.getTime()
  )
    return "unknown";
  if (
    renewalVerified &&
    evidence.cutoff !== undefined &&
    (pending || matchesEnd(request, evidence.cutoff))
  )
    return "confirmed";
  return "proceed";
}

// @lat: [[storage#Acceptance composition]]
// A failed reservation must not roll back a recovered edit or an independent restriction.
export const checkpointEnd = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  source: SynzaSubscription,
  evidence: AgreementEvidence,
  recovered: ScheduledChange | undefined,
) {
  if (recovered) {
    const { changed } = yield* acceptChange(ctx, tx, recovered, "retained", evidence);
    return { changed };
  }
  const loss = independentFacts(source, evidence);
  if (loss && (source.accessEndsAt || loss.condition === "restricted")) {
    const { changed } = yield* acceptAgreement(ctx, tx, loss);
    return { changed };
  }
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
  const {
    freeVersionId,
    scheduledChangeId,
    source: { synzaCustomerId, id: assignmentId },
  } = request;
  if (!freeVersionId) return;
  const position = yield* endAssignments(ctx, tx, request);
  const { current } = position;
  if (current.accessEndsAt && current.accessEndsAt <= (yield* DateTime.nowAsDate))
    return yield* new SubscriptionConflict({ assignmentId });
  const target = yield* selectFree(ctx, tx, position, freeVersionId, scheduledChangeId);
  // A refusal releases only a selection created for this dispatch.
  const withdrawOnRefusal: AgreementFacts | undefined =
    target.phase === "pending"
      ? { synzaCustomerId, assignmentId, withdrawFreeId: target.id }
      : undefined;
  return { selectionId: target.id, withdrawOnRefusal };
});

const endAssignments = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  { source }: EndRequest,
) {
  const position = yield* readAgreement(ctx, tx, source.synzaCustomerId, source.id);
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
  const conflict = new SubscriptionConflict({ assignmentId: source.id });
  const selections = rows.filter((row) => row.id !== scheduledChangeId);
  if (selections.some((s) => s.billingInterval || s.phase === "pending")) return yield* conflict;
  const same = selections.find((s) => s.planVersionId === freeVersionId);
  const version =
    same?.planVersion ?? Option.getOrUndefined(yield* readPlanVersion(tx, tables, freeVersionId));
  if (
    !version?.groupId ||
    !isFreeVersion(version) ||
    version.groupId !== source.planVersion?.groupId
  )
    return yield* conflict;
  if (same) return same;
  const target = yield* tx.insert(tables.synza_subscription, {
    synzaCustomerId: source.synzaCustomerId,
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
    readonly condition?: AgreementFacts["condition"];
  },
  appliedId?: string,
  confirmFreeId?: string,
) {
  const position = yield* endAssignments(ctx, tx, request);
  const { selections, current } = position;
  const { freeVersionId, scheduledChangeId } = request;
  const { cutoff, terminated } = evidence;
  // @lat: [[subscription#Scheduled activation]]
  if (appliedId && !terminated) {
    const [scheduled] = position.scheduled;
    if (!scheduled?.billingInterval || scheduled.id !== appliedId || freeVersionId)
      return yield* new SubscriptionUnknown();
  }
  const now = yield* DateTime.nowAsDate;
  let outcome: "terminated" | "unknown" | "accepted" | "scheduled" | "refused";
  let target: SubscriptionWithVersion | undefined;
  if (terminated) outcome = "terminated";
  else if (cutoff === undefined || !matchesEnd(request, cutoff)) outcome = "unknown";
  else if (!cutoff) outcome = "accepted";
  else if (!freeVersionId) outcome = "scheduled";
  else if (confirmFreeId) {
    const reserved = selections.find((row) => row.id === confirmFreeId);
    if (reserved?.planVersionId !== freeVersionId) return yield* new SubscriptionUnknown();
    outcome = "scheduled";
  } else {
    if (cutoff <= now || (current.accessEndsAt && current.accessEndsAt <= now)) outcome = "refused";
    else {
      target = yield* selectFree(ctx, tx, position, freeVersionId, scheduledChangeId);
      outcome = "scheduled";
    }
  }
  // @lat: [[subscription#Resume]]
  // Clearance alone is not evidence of restored eligibility.
  const facts: AgreementFacts = {
    synzaCustomerId: request.source.synzaCustomerId,
    assignmentId: request.source.id,
    cutoff: evidence.cutoff,
    terminated: evidence.terminated,
    condition: evidence.condition === "restricted" ? evidence.condition : undefined,
    confirmFreeId: target?.id ?? confirmFreeId,
    clearChangeId:
      !appliedId && (outcome === "scheduled" || outcome === "accepted")
        ? request.scheduledChangeId
        : undefined,
  };
  if (target?.phase === "pending") selections.push(target);
  const accepted = yield* applyAgreement(ctx, tx, facts, position, now);
  return { ...accepted, outcome };
});
