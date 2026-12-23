/* Reserve and accept paid changes at the agreed renewal boundary. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { Catalog } from "#catalog/versions.ts";

import { activateSelection } from "./activation.ts";
import type { ActivationTables } from "./activation.ts";
import { applyAgreement, assignments } from "./agreement.ts";
import { SubscriptionUnknown } from "./end.ts";
import { matches, SubscriptionConflict } from "./start.ts";
import type { StartTerms } from "./start.ts";

export interface ChangeRequest {
  readonly source: StartTerms;
  readonly target: Omit<StartTerms, "customerId" | "sourceAssignmentId" | "selectionId">;
  readonly cutoff: Date | null;
  readonly previousId: string | undefined;
  readonly previous: StartTerms | undefined;
  readonly selectionId: string | undefined;
  readonly boundary: Date | null | undefined;
}

export type ChangeProvider<E> = (
  tx: JazzTransaction,
  request: ChangeRequest,
) => Effect.Effect<
  {
    readonly execute: (notify: (customerId: string) => Effect.Effect<void>) => Effect.Effect<
      {
        readonly changed?: string | undefined;
        readonly outcome: "scheduled" | "accepted" | "refused" | "unknown";
      },
      E
    >;
  },
  E
>;

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const reserveChange = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  request: ChangeRequest,
  boundary: Date,
) {
  const { cutoff } = request;
  const now = yield* DateTime.nowAsDate;
  if (request.selectionId || !(boundary > now) || (cutoff && cutoff <= now))
    return yield* new SubscriptionConflict({ selectionId: request.source.selectionId });
  return yield* reservePaidSelection(tx, tables, request, boundary);
});

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const reservePaidSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  {
    source,
    target,
    previousId,
    cutoff,
  }: Pick<ChangeRequest, "source" | "target" | "previousId" | "cutoff">,
  boundary?: Date,
) {
  const conflict = new SubscriptionConflict({ selectionId: source.selectionId });
  const rows = yield* assignments(tx, tables, source.customerId);
  const current = rows?.find((row) => row.id === source.selectionId);
  const previous = rows?.find(
    (row) => row.sourceAssignmentId === source.selectionId && row.phase === "scheduled",
  );
  const version = Option.getOrUndefined(
    yield* tx.one(tables.synza_plan_version.where({ id: target.planVersionId })),
  );
  if (
    !rows ||
    !current?.planVersion ||
    current.phase !== "accepted" ||
    !matches(current, source) ||
    current.accessEndsAt?.getTime() !== cutoff?.getTime() ||
    previous?.id !== previousId ||
    !version ||
    version.groupId !== current.planVersion.groupId ||
    version.priceCurrency !== source.currency ||
    target.currency !== source.currency ||
    (version.planId === current.planVersion.planId
      ? !boundary || version.id !== current.planVersionId
      : !version.groupId) ||
    rows.some(
      (row) =>
        row !== current &&
        row !== previous &&
        (!row.planVersion ||
          row.sourceAssignmentId === current.id ||
          row.planVersion.planId === version.planId ||
          (version.groupId && row.planVersion.groupId === version.groupId)),
    )
  )
    return yield* conflict;
  const selection = yield* tx.insert(tables.synza_subscription, {
    customerId: source.customerId,
    sourceAssignmentId: current.id,
    phase: "pending",
    timing: boundary ? "periodEnd" : "immediate",
    boundaryAt: boundary ?? null,
    planVersionId: target.planVersionId,
    billingInterval: target.interval,
    billingIntervalCount: target.intervalCount,
  });
  return {
    ...target,
    selectionId: selection.id,
    customerId: source.customerId,
    sourceAssignmentId: current.id,
  } satisfies StartTerms;
});

interface ChangeFacts {
  readonly source: StartTerms;
  readonly target: StartTerms;
  readonly boundary: Date;
  readonly state: "scheduled" | "applied" | "rejected";
  readonly eligibility: "eligible" | "ineligible" | undefined;
  readonly cutoff: Date | null | undefined;
}

// @lat: [[subscription#Scheduled activation]]
export const acceptChange = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  catalog: Catalog,
  facts: ChangeFacts,
) {
  const { source, target, boundary, state, eligibility, cutoff } = facts;
  const { customerId } = source;
  const rows = yield* assignments(tx, tables, customerId);
  const current = rows?.find((row) => row.id === source.selectionId);
  const selection = rows?.find((row) => row.id === target.selectionId);
  if (
    !rows ||
    !current?.planVersion ||
    current.phase !== "accepted" ||
    !matches(current, source) ||
    !selection?.planVersion ||
    !matches(selection, target) ||
    selection.timing !== "periodEnd" ||
    selection.sourceAssignmentId !== current.id ||
    selection.boundaryAt?.getTime() !== boundary.getTime() ||
    selection.planVersion.groupId !== current.planVersion.groupId ||
    (selection.phase !== "pending" && selection.phase !== "scheduled")
  )
    return yield* new SubscriptionUnknown();
  if (state === "rejected") {
    if (selection.phase !== "pending") return yield* new SubscriptionUnknown();
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    return { outcome: "refused", changed: undefined } as const;
  }
  const previous = rows.find(
    (row) =>
      row !== selection && row.sourceAssignmentId === current.id && row.phase === "scheduled",
  );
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
    tx,
    tables,
    catalog,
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
    rows,
    current,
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
    yield* activateSelection(tx, tables, selection, now, current, cutoff);
  }
  return { outcome: "accepted", changed: customerId } as const;
});
