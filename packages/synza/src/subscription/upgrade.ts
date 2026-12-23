/* Admit and accept immediate upgrades against the original assignment. */
import { DateTime, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { Catalog } from "#catalog/versions.ts";

import { activateSelection } from "./activation.ts";
import type { ActivationTables } from "./activation.ts";
import { applyAgreement, assignments } from "./agreement.ts";
import { reservePaidSelection } from "./change.ts";
import { SubscriptionUnknown } from "./end.ts";
import { matches } from "./start.ts";
import type { PaidSelection, StartState, StartTerms } from "./start.ts";

export interface UpgradeRequest {
  readonly source: StartTerms;
  readonly target: Omit<StartTerms, "customerId" | "sourceAssignmentId" | "selectionId">;
  readonly selectionId?: string;
}

export type UpgradeProvider<A, E> = (
  tx: JazzTransaction,
  request: UpgradeRequest,
) => Effect.Effect<
  {
    readonly execute: (notify: (customerId: string) => Effect.Effect<void>) => Effect.Effect<
      {
        readonly accepted: boolean;
        readonly changed?: string | undefined;
        readonly state: Exclude<StartState<A>, { status: "checkout" }>;
      },
      E
    >;
  },
  E
>;

// @lat: [[authorization#Host boundary]]
export function reserveUpgrade(
  tx: JazzTransaction,
  tables: ActivationTables,
  { source, target }: UpgradeRequest,
) {
  return reservePaidSelection(tx, tables, { source, target, previousId: undefined, cutoff: null });
}

export interface ReplacementEvidence {
  readonly source: StartTerms;
  readonly target: StartTerms;
  readonly application: "pending" | "applied" | "absent" | "unknown";
  readonly payment: "paid" | "void" | "outstanding" | "unverified";
  readonly eligibility: "eligible" | "ineligible" | "trial" | undefined;
  readonly terminated: boolean;
  readonly cutoff: Date | null | undefined;
  readonly cleared: boolean;
}

export interface ReplacementResult {
  readonly outcome: "activated" | "alreadyActive" | "closed" | "pending" | "unknown";
  readonly changed: string | undefined;
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const acceptReplacement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  catalog: Catalog,
  evidence: ReplacementEvidence,
) {
  const { source, target, application, payment, eligibility, terminated, cutoff, cleared } =
    evidence;
  const rows = yield* assignments(tx, tables, source.customerId);
  if (!rows) return yield* new SubscriptionUnknown();
  const replacement = yield* replacementSelection(rows, source, target);
  const { selection, current } = replacement;
  if (selection.phase === "accepted")
    return { outcome: "alreadyActive", changed: undefined } satisfies ReplacementResult;

  if (!current && !terminated) return yield* new SubscriptionUnknown();

  const settled = application === "applied" && payment === "paid";
  const expired = application === "absent" && payment === "void";
  let outcome: ReplacementResult["outcome"];
  if (expired || (terminated && settled)) {
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
    outcome = "closed";
  } else if (settled && !terminated && eligibility === "eligible") {
    if (yield* activateUpgrade(tx, tables, replacement, cutoff, cleared))
      return { outcome: "activated", changed: source.customerId } satisfies ReplacementResult;
    outcome = "unknown";
  } else {
    outcome =
      application === "unknown" || application === "absent" || terminated ? "unknown" : "pending";
  }

  // @lat: [[subscription#Renewal and payment failure]]
  // A verified pending update leaves the source in force, even without its payment details.
  const sourceCurrent = application === "pending" || expired;
  const { changed } = yield* applyAgreement(
    tx,
    tables,
    catalog,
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
    rows,
    current,
  );
  return { outcome, changed } satisfies ReplacementResult;
});

// @lat: [[subscription#New subscriptions#Activation]]
export const acceptUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  facts: {
    source: StartTerms;
    target: StartTerms;
    outcome: "pending" | "closed" | "applied";
    eligible: boolean;
    cutoff: Date | null | undefined;
    cleared: boolean;
  },
) {
  const { source, target, outcome, cutoff } = facts;
  const rows = (yield* assignments(tx, tables, source.customerId)) ?? [];
  const replacement = yield* replacementSelection(rows, source, target);
  const { selection } = replacement;
  if (selection.phase === "accepted") return { accepted: true, changed: undefined };
  if (outcome === "closed")
    yield* tx.update(tables.synza_subscription, selection.id, { phase: "closed" });
  if (outcome !== "applied") return { accepted: false, changed: undefined };
  if (!facts.eligible || !(yield* activateUpgrade(tx, tables, replacement, cutoff, facts.cleared)))
    return yield* new SubscriptionUnknown();
  return { accepted: true, changed: source.customerId };
});

const replacementSelection = Effect.fnUntraced(function* (
  rows: readonly PaidSelection[],
  source: StartTerms,
  target: StartTerms,
) {
  const selection = rows.find((row) => row.id === target.selectionId);
  if (
    !selection ||
    target.customerId !== source.customerId ||
    !matches(selection, target) ||
    selection.timing !== "immediate" ||
    selection.sourceAssignmentId !== source.selectionId ||
    !selection.planVersion?.groupId ||
    (selection.phase !== "pending" && selection.phase !== "accepted")
  )
    return yield* new SubscriptionUnknown();
  const current = rows.find((row) => row.id === source.selectionId);
  if (current && (!matches(current, source) || current.phase !== "accepted"))
    return yield* new SubscriptionUnknown();
  return { rows, current, selection, version: selection.planVersion };
});

const activateUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  { rows, current, selection, version }: Effect.Success<ReturnType<typeof replacementSelection>>,
  cutoff: Date | null | undefined,
  cleared: boolean,
) {
  const { groupId, planId } = version;
  const activatedAt = yield* DateTime.nowAsDate;
  if (
    !current ||
    current.planVersion?.groupId !== groupId ||
    rows.some(
      (row) =>
        row !== current &&
        row !== selection &&
        (!row.planVersion ||
          row.planVersion.groupId === groupId ||
          row.planVersion.planId === planId ||
          row.sourceAssignmentId === current.id),
    )
  )
    return yield* new SubscriptionUnknown();
  if (
    cutoff === undefined ||
    (cutoff && cutoff <= activatedAt) ||
    (current.accessEndsAt && !cutoff && !cleared)
  )
    return false;
  yield* activateSelection(tx, tables, selection, activatedAt, current, cutoff);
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
