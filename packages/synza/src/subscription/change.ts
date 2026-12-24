/* Reserve paid selections and accept scheduled changes or immediate upgrades. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { getTerms } from "#catalog/offers.ts";
import type { BillingContext } from "#setup/context.ts";

import { activateSelection, conflictsWithPlan } from "./activation.ts";
import { applyAgreement, readAgreement } from "./agreement.ts";
import { SubscriptionConflict, SubscriptionUnknown } from "./contracts.ts";
import type { PaidChange } from "./contracts.ts";
import { bindTerms, matchesTerms } from "./terms.ts";
import type { SubscriptionTerms, SubscriptionWithVersion } from "./terms.ts";

type Context = Pick<BillingContext, "tables" | "catalog">;

type Reservation = PaidChange &
  (
    | { readonly timing: "immediate" }
    | {
        readonly timing: "periodEnd";
        readonly boundary: Date;
        readonly cutoff: Date | null;
        readonly previousId: string | undefined;
      }
  );

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const reserveChange = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  request: Reservation,
) {
  const { tables } = ctx;
  const { source, target, timing } = request;
  const conflict = new SubscriptionConflict({ selectionId: source.selectionId });
  if ("selectionId" in target) return yield* conflict;
  if (timing === "periodEnd") {
    const { boundary, cutoff } = request;
    const now = yield* DateTime.nowAsDate;
    if (!(boundary > now) || (cutoff && cutoff <= now)) return yield* conflict;
  }
  const position = yield* readAgreement(ctx, tx, source.customerId, source.selectionId);
  const current = position?.current;
  if (
    !position ||
    !current?.planVersion ||
    current.phase !== "accepted" ||
    !matchesTerms(current, source)
  )
    return yield* conflict;
  const previous = position.scheduled[0];
  if (timing === "immediate") {
    if (current.accessEndsAt || previous) return yield* conflict;
  } else if (
    current.accessEndsAt?.getTime() !== request.cutoff?.getTime() ||
    previous?.id !== request.previousId
  )
    return yield* conflict;

  const version =
    target.planVersionId === current.planVersionId
      ? current.planVersion
      : Option.getOrUndefined(yield* getTerms(tx, tables, target.planVersionId));
  if (
    !version ||
    !compatibleChange(current.planVersion, version) ||
    target.currency !== source.currency ||
    (timing === "immediate" && version.id === current.planVersionId) ||
    hasCompetingSelection(position.rows, current, previous, version)
  )
    return yield* conflict;
  const selection = yield* tx.insert(tables.synza_subscription, {
    customerId: source.customerId,
    sourceAssignmentId: current.id,
    phase: "pending",
    timing,
    boundaryAt: timing === "periodEnd" ? request.boundary : null,
    planVersionId: target.planVersionId,
    billingInterval: target.interval,
    billingIntervalCount: target.intervalCount,
  });
  return bindTerms(selection, target);
});

type Version = NonNullable<SubscriptionWithVersion["planVersion"]>;

// @lat: [[subscription#Change a Plan#Paid change admission]]
export function compatibleChange(source: Version, target: Version) {
  return (
    source.priceCurrency === target.priceCurrency &&
    source.groupId === target.groupId &&
    (source.planId === target.planId ? source.id === target.id : !!source.groupId)
  );
}

// @lat: [[subscription#Change a Plan#Paid change admission]]
function hasCompetingSelection(
  rows: readonly SubscriptionWithVersion[],
  current: SubscriptionWithVersion,
  allowed: SubscriptionWithVersion | undefined,
  version: { planId: string; groupId: string | null },
) {
  return rows.some(
    (row) =>
      row !== current &&
      row !== allowed &&
      (row.sourceAssignmentId === current.id || conflictsWithPlan(row, version)),
  );
}

interface ChangeFacts {
  readonly source: SubscriptionTerms;
  readonly target: SubscriptionTerms;
  readonly boundary: Date;
  readonly state: "scheduled" | "applied" | "rejected";
  readonly eligibility: "eligible" | "ineligible" | undefined;
  readonly cutoff: Date | null | undefined;
}

// @lat: [[subscription#Scheduled activation]]
export const acceptChange = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  facts: ChangeFacts,
) {
  const { tables } = ctx;
  const { source, target, boundary, state, eligibility, cutoff } = facts;
  const { customerId } = source;
  const position = yield* readChange(ctx, tx, source, target, "periodEnd");
  const { current, selection } = position;
  if (
    !current ||
    selection.boundaryAt?.getTime() !== boundary.getTime() ||
    position.version.groupId !== current.planVersion?.groupId
  )
    return yield* new SubscriptionUnknown();
  if (state === "rejected") {
    if (selection.phase !== "pending") return yield* new SubscriptionUnknown();
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    return { outcome: "refused", changed: undefined } as const;
  }
  const previous = position.scheduled[0];
  const now = yield* DateTime.nowAsDate;
  const activity = {
    customerId,
    subscriptionId: current.id,
    planVersionId: current.planVersionId,
    recordedAt: now,
  };
  const confirmed = selection.phase === "pending";
  const cycleOnly = selection.planVersionId === current.planVersionId;
  const activate =
    state === "applied" &&
    now >= boundary &&
    eligibility === "eligible" &&
    cutoff !== undefined &&
    (!cutoff || cutoff > now);
  if (confirmed && cutoff !== null) return yield* new SubscriptionUnknown();
  const result = yield* applyAgreement(
    ctx,
    tx,
    {
      customerId,
      assignmentId: current.id,
      cutoff,
      eligibility:
        state === "scheduled" || eligibility === "ineligible" || (cycleOnly && activate)
          ? eligibility
          : undefined,
      clearChangeId: confirmed && previous?.billingInterval ? previous.id : undefined,
    },
    position,
  );
  if (confirmed) {
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "scheduled" });
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.change_scheduled",
      effectiveAt: boundary,
      details: {
        targetAssignmentId: selection.id,
        targetPlanVersionId: target.planVersionId,
        interval: target.interval,
        intervalCount: target.intervalCount,
      },
    });
  }
  const changed = confirmed ? customerId : result.changed;
  if (state === "scheduled") return { outcome: "scheduled", changed } as const;
  if (!activate) return { outcome: "unknown", changed } as const;

  // @lat: [[subscription#Change the billing cycle]]
  if (cycleOnly) {
    yield* tx.update(tables.synza_subscription, current.id, {
      billingInterval: target.interval,
      billingIntervalCount: target.intervalCount,
    });
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.cycle_changed",
      effectiveAt: now,
      details: {
        previousInterval: source.interval,
        previousIntervalCount: source.intervalCount,
        interval: target.interval,
        intervalCount: target.intervalCount,
      },
    });
  } else {
    // @lat: [[subscription#Change a Plan#Replacement allowances]]
    yield* activateSelection(ctx, tx, selection, now, current, cutoff);
  }
  return {
    outcome: "accepted",
    assignmentId: cycleOnly ? current.id : selection.id,
    changed: customerId,
  } as const;
});

export interface ReplacementEvidence {
  readonly source: SubscriptionTerms;
  readonly target: SubscriptionTerms;
  readonly application: "pending" | "applied" | "absent" | "unknown";
  readonly payment: "paid" | "void" | "outstanding" | "unverified";
  readonly eligibility: "eligible" | "ineligible" | "trial" | undefined;
  readonly terminated: boolean;
  readonly cutoff: Date | null | undefined;
  readonly cleared: boolean;
}

interface ReplacementResult {
  readonly assignmentId?: string;
  readonly outcome: "activated" | "alreadyActive" | "closed" | "pending" | "unknown";
  readonly changed: string | undefined;
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const acceptUpgrade = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  evidence: ReplacementEvidence,
) {
  const { source, target, application, payment, eligibility, terminated, cutoff, cleared } =
    evidence;
  const { tables } = ctx;
  const position = yield* readChange(ctx, tx, source, target, "immediate");
  const { selection, current } = position;
  if (selection.phase === "accepted")
    return { outcome: "alreadyActive", changed: undefined } satisfies ReplacementResult;

  if (!current && !terminated) return yield* new SubscriptionUnknown();

  const settled = application === "applied" && payment === "paid";
  const expired = application === "absent" && payment === "void";
  let outcome: ReplacementResult["outcome"];
  if (expired || (terminated && settled)) {
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    outcome = "closed";
  } else if (settled && eligibility === "eligible") {
    if (yield* activateUpgrade(ctx, tx, position, cutoff, cleared))
      return {
        outcome: "activated",
        assignmentId: selection.id,
        changed: source.customerId,
      } satisfies ReplacementResult;
    outcome = "unknown";
  } else {
    outcome =
      application === "unknown" || application === "absent" || terminated ? "unknown" : "pending";
  }

  // @lat: [[subscription#Renewal and payment failure]]
  // A verified pending update leaves the source in force, even without its payment details.
  const sourceCurrent = application === "pending" || expired;
  const { changed } = yield* applyAgreement(
    ctx,
    tx,
    {
      customerId: source.customerId,
      assignmentId: source.selectionId,
      terminated,
      // A later target cutoff belongs to activation, not to the still-assigned source.
      cutoff:
        sourceCurrent ||
        (cleared && cutoff === null) ||
        (cutoff && (!current?.accessEndsAt || cutoff < current.accessEndsAt))
          ? cutoff
          : undefined,
      eligibility:
        eligibility === "ineligible"
          ? "ineligible"
          : sourceCurrent && eligibility && cutoff !== undefined
            ? "eligible"
            : undefined,
    },
    position,
  );
  return { outcome, changed } satisfies ReplacementResult;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const refuseChange = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  source: SubscriptionTerms,
  target: SubscriptionTerms,
) {
  const { tables } = ctx;
  const { selection } = yield* readChange(ctx, tx, source, target, "immediate");
  if (selection.phase === "pending")
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const readChange = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  source: SubscriptionTerms,
  target: SubscriptionTerms,
  timing: "periodEnd" | "immediate",
) {
  const position = yield* readAgreement(ctx, tx, source.customerId, source.selectionId);
  const selection = position?.selections.find((row) => row.id === target.selectionId);
  if (
    !position ||
    !selection?.planVersion ||
    !matchesTerms(selection, target) ||
    selection.timing !== timing ||
    (timing === "immediate" && !selection.planVersion.groupId) ||
    (selection.phase !== "pending" &&
      selection.phase !== (timing === "immediate" ? "accepted" : "scheduled"))
  )
    return yield* new SubscriptionUnknown();
  const { current } = position;
  if (current && (!matchesTerms(current, source) || current.phase !== "accepted"))
    return yield* new SubscriptionUnknown();
  return { ...position, selection, version: selection.planVersion };
});

const activateUpgrade = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  { rows, current, selection, version }: Effect.Success<ReturnType<typeof readChange>>,
  cutoff: Date | null | undefined,
  cleared: boolean,
) {
  const { tables } = ctx;
  const activatedAt = yield* DateTime.nowAsDate;
  if (
    !current ||
    current.planVersion?.groupId !== version.groupId ||
    hasCompetingSelection(rows, current, selection, version)
  )
    return yield* new SubscriptionUnknown();
  if (
    cutoff === undefined ||
    (cutoff && cutoff <= activatedAt) ||
    (current.accessEndsAt && !cutoff && !cleared)
  )
    return false;
  yield* activateSelection(ctx, tx, selection, activatedAt, current, cutoff);
  if (cutoff && cutoff.getTime() !== current.accessEndsAt?.getTime())
    yield* tx.insert(tables.synza_activity_log, {
      kind: "subscription.end_scheduled",
      customerId: current.customerId,
      subscriptionId: selection.id,
      planVersionId: selection.planVersionId,
      recordedAt: activatedAt,
      effectiveAt: cutoff,
      details: { cutoff: cutoff.toISOString() },
    });
  return true;
});
