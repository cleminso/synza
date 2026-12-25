/* Reserve paid selections and accept scheduled changes or immediate upgrades. */
import { DateTime, Effect, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { readPlanVersion } from "#catalog/offers.ts";
import type { BillingContext } from "#setup/context.ts";

import { activateSelection, conflictsWithPlan } from "./activation.ts";
import { applyAgreement, independentFacts, readAgreement } from "./agreement.ts";
import type { AgreementEvidence } from "./agreement.ts";
import { SubscriptionConflict, SubscriptionUnknown } from "./contracts.ts";
import type { NewChange } from "./contracts.ts";
import { matchesRecurringTerms } from "./terms.ts";
import type {
  VersionedSubscription,
  Change,
  PricedSubscription,
  SubscriptionWithVersion,
} from "./terms.ts";

type Context = Pick<BillingContext, "tables" | "catalog">;
type Condition = AgreementEvidence["condition"];

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const reserveChange = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  request: NewChange,
  condition: Condition,
  schedule?: { readonly boundary: Date; readonly previousId: string | undefined },
): Effect.fn.Return<Change, JazzError | SubscriptionConflict | SubscriptionUnknown> {
  const { source, target } = request;
  const { tables } = ctx;
  const conflict = new SubscriptionConflict({ assignmentId: source.row.id });
  const timing = schedule ? "periodEnd" : "immediate";
  const position = yield* readAgreement(ctx, tx, source.row.synzaCustomerId, source.row.id);
  const current = position?.current;
  if (
    !position ||
    !current ||
    current.phase !== "accepted" ||
    !matches(current, source) ||
    current.accessEndsAt?.getTime() !== source.row.accessEndsAt?.getTime()
  )
    return yield* conflict;
  const previous = position.scheduled[0];
  if (previous?.id !== schedule?.previousId || (!schedule && current.accessEndsAt))
    return yield* conflict;
  const pending = position.selections.find((row) => row.phase === "pending");
  if (pending) {
    if (pending.timing !== timing || !matchesRecurringTerms(pending, target))
      return yield* conflict;
    // Only selection can authorize continuation. A new reservation cannot claim existing work.
    return yield* new SubscriptionUnknown();
  }
  if (schedule) {
    const now = yield* DateTime.nowAsDate;
    if (
      !(schedule.boundary > now) ||
      (current.accessEndsAt && current.accessEndsAt <= now) ||
      (condition !== "active" && condition !== "trial" && condition !== "recovering")
    )
      return yield* conflict;
  } else if (condition !== "active") return yield* conflict;

  const version =
    target.planVersionId === current.planVersionId
      ? current.planVersion
      : Option.getOrUndefined(yield* readPlanVersion(tx, tables, target.planVersionId));
  if (!version || hasCompetingSelection(position.rows, current, previous, version))
    return yield* conflict;
  const selection = yield* tx.insert(tables.synza_subscription, {
    synzaCustomerId: source.row.synzaCustomerId,
    sourceAssignmentId: current.id,
    phase: "pending",
    timing,
    boundaryAt: schedule?.boundary ?? null,
    planVersionId: target.planVersionId,
    billingInterval: target.interval,
    billingIntervalCount: target.intervalCount,
  });
  const row = { ...selection, planVersion: version };
  return { source, target: { row, price: target } };
});

type Version = VersionedSubscription["planVersion"];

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

export interface ScheduledChange extends Change {
  readonly boundary: Date;
}

// @lat: [[subscription#Scheduled activation]]
export const acceptChange = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  change: ScheduledChange,
  ...[state, evidence]:
    | [state: "rejected"]
    | [state: "scheduled" | "applied" | "retained", evidence: AgreementEvidence]
) {
  const { tables } = ctx;
  const { source, target, boundary } = change;
  const { synzaCustomerId } = source.row;
  const position = yield* readChange(ctx, tx, change, "periodEnd");
  const { current, selection } = position;
  if (
    !current ||
    selection.boundaryAt?.getTime() !== boundary.getTime() ||
    selection.planVersion.groupId !== current.planVersion?.groupId
  )
    return yield* new SubscriptionUnknown();
  if (state === "rejected") {
    if (selection.phase !== "pending") return yield* new SubscriptionUnknown();
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    return { outcome: "refused", changed: undefined } as const;
  }
  const { condition, cutoff } = evidence;
  const previous = position.scheduled[0];
  const now = yield* DateTime.nowAsDate;
  const activity = {
    synzaCustomerId,
    subscriptionId: current.id,
    planVersionId: current.planVersionId,
    recordedAt: now,
  };
  const confirmed = selection.phase === "pending";
  const cycleOnly = selection.planVersionId === current.planVersionId;
  const activate =
    state === "applied" &&
    now >= boundary &&
    condition === "active" &&
    cutoff !== undefined &&
    (!cutoff || cutoff > now);
  if (confirmed && cutoff !== null) return yield* new SubscriptionUnknown();
  const result = yield* applyAgreement(
    ctx,
    tx,
    {
      synzaCustomerId,
      assignmentId: current.id,
      cutoff,
      condition:
        state === "scheduled" || condition === "restricted" || (cycleOnly && activate)
          ? condition
          : "unknown",
      clearChangeId: confirmed && previous?.billingInterval ? previous.id : undefined,
    },
    position,
    now,
  );
  if (confirmed) {
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "scheduled" });
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.change_scheduled",
      effectiveAt: boundary,
      details: {
        targetAssignmentId: selection.id,
        targetPlanVersionId: target.price.planVersionId,
        interval: target.price.interval,
        intervalCount: target.price.intervalCount,
      },
    });
  }
  const changed = confirmed ? synzaCustomerId : result.changed;
  if (state === "scheduled") return { outcome: "scheduled", changed } as const;
  if (!activate) return { outcome: "unknown", changed } as const;

  // @lat: [[subscription#Change the billing cycle]]
  if (cycleOnly) {
    yield* tx.update(tables.synza_subscription, current.id, {
      billingInterval: target.price.interval,
      billingIntervalCount: target.price.intervalCount,
    });
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    yield* tx.insert(tables.synza_activity_log, {
      ...activity,
      kind: "subscription.cycle_changed",
      effectiveAt: now,
      details: {
        previousInterval: source.price.interval,
        previousIntervalCount: source.price.intervalCount,
        interval: target.price.interval,
        intervalCount: target.price.intervalCount,
      },
    });
  } else {
    // @lat: [[subscription#Change a Plan#Replacement allowances]]
    yield* activateSelection(ctx, tx, selection, now, current, cutoff);
  }
  return {
    outcome: "accepted",
    assignmentId: cycleOnly ? current.id : selection.id,
    changed: synzaCustomerId,
  } as const;
});

export interface AdjustmentEvidence {
  readonly application: "pending" | "applied" | "absent" | "unknown";
  readonly payment: "paid" | "void" | "outstanding" | "unverified";
  readonly cleared: boolean;
}

export interface ReplacementResult {
  readonly assignmentId?: string;
  readonly outcome: "activated" | "alreadyActive" | "closed" | "pending" | "unknown";
  readonly changed: string | undefined;
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const acceptUpgrade = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  change: Change,
  agreement: AgreementEvidence,
  { application, payment, cleared }: AdjustmentEvidence,
) {
  const { condition, terminated, cutoff } = agreement;
  const { tables } = ctx;
  const { source } = change;
  const position = yield* readChange(ctx, tx, change, "immediate");
  const { selection, current } = position;
  if (selection.phase === "accepted")
    return { outcome: "alreadyActive", changed: undefined } satisfies ReplacementResult;

  if (!current && !terminated) return yield* new SubscriptionUnknown();

  const now = yield* DateTime.nowAsDate;
  const settled = application === "applied" && payment === "paid";
  const expired = application === "absent" && payment === "void";
  let outcome: ReplacementResult["outcome"];
  if (expired || (terminated && settled)) {
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    outcome = "closed";
  } else if (settled && current?.accessEndsAt && cutoff === null && !cleared) {
    outcome = "unknown";
  } else if (settled && condition === "active") {
    if (yield* activateUpgrade(ctx, tx, position, cutoff, now))
      return {
        outcome: "activated",
        assignmentId: selection.id,
        changed: source.row.synzaCustomerId,
      } satisfies ReplacementResult;
    outcome = "unknown";
  } else {
    outcome =
      application === "unknown" || application === "absent" || terminated ? "unknown" : "pending";
  }

  // @lat: [[subscription#Renewal and payment failure]]
  // A verified pending update leaves the source in force, even without its payment details.
  const sourceCurrent = application === "pending" || expired;
  const loss = current && independentFacts(current, agreement);
  const { changed } = yield* applyAgreement(
    ctx,
    tx,
    {
      synzaCustomerId: source.row.synzaCustomerId,
      assignmentId: source.row.id,
      terminated,
      // A later target cutoff belongs to activation, not to the still-assigned source.
      cutoff: sourceCurrent || (cleared && cutoff === null) ? cutoff : loss?.cutoff,
      condition: sourceCurrent && cutoff !== undefined ? condition : loss?.condition,
    },
    position,
    now,
  );
  return { outcome, changed } satisfies ReplacementResult;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const refuseChange = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  change: Change,
) {
  const { tables } = ctx;
  const { selection } = yield* readChange(ctx, tx, change, "immediate");
  if (selection.phase === "pending")
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const readChange = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  { source, target }: Change,
  timing: "periodEnd" | "immediate",
) {
  const position = yield* readAgreement(ctx, tx, source.row.synzaCustomerId, source.row.id);
  const selection = position?.selections.find((row) => row.id === target.row.id);
  if (
    !position ||
    !selection ||
    !matches(selection, target) ||
    selection.timing !== timing ||
    (timing === "immediate" && !selection.planVersion.groupId) ||
    (selection.phase !== "pending" &&
      selection.phase !== (timing === "immediate" ? "accepted" : "scheduled"))
  )
    return yield* new SubscriptionUnknown();
  const { current } = position;
  if (current && (!matches(current, source) || current.phase !== "accepted"))
    return yield* new SubscriptionUnknown();
  return { ...position, selection };
});

const activateUpgrade = Effect.fnUntraced(function* (
  ctx: Pick<Context, "tables">,
  tx: JazzTransaction,
  { rows, current, selection }: Effect.Success<ReturnType<typeof readChange>>,
  cutoff: Date | null | undefined,
  activatedAt: Date,
) {
  const { tables } = ctx;
  if (
    !current ||
    current.planVersion?.groupId !== selection.planVersion.groupId ||
    hasCompetingSelection(rows, current, selection, selection.planVersion)
  )
    return yield* new SubscriptionUnknown();
  if (cutoff === undefined || (cutoff && cutoff <= activatedAt)) return false;
  // @lat: [[activity#Acceptance scenarios]]
  // Activation bypasses applyAgreement. Preserve a Resume verified with this replacement.
  if (current.accessEndsAt && !cutoff)
    yield* tx.insert(tables.synza_activity_log, {
      kind: "subscription.intent_cleared",
      synzaCustomerId: current.synzaCustomerId,
      subscriptionId: current.id,
      planVersionId: current.planVersionId,
      recordedAt: activatedAt,
      effectiveAt: activatedAt,
      details: { cutoff: current.accessEndsAt.toISOString() },
    });
  yield* activateSelection(ctx, tx, selection, activatedAt, current, cutoff);
  if (cutoff && cutoff.getTime() !== current.accessEndsAt?.getTime())
    yield* tx.insert(tables.synza_activity_log, {
      kind: "subscription.end_scheduled",
      synzaCustomerId: current.synzaCustomerId,
      subscriptionId: selection.id,
      planVersionId: selection.planVersionId,
      recordedAt: activatedAt,
      effectiveAt: cutoff,
      details: { cutoff: cutoff.toISOString() },
    });
  return true;
});

function matches(
  row: SubscriptionWithVersion,
  expected: PricedSubscription,
): row is VersionedSubscription {
  return (
    row.id === expected.row.id &&
    row.synzaCustomerId === expected.row.synzaCustomerId &&
    row.sourceAssignmentId === expected.row.sourceAssignmentId &&
    matchesRecurringTerms(row, expected.price)
  );
}
