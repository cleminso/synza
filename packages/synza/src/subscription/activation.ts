/* Accept assignments, allowances and Activity in the caller's transaction. */
import { DateTime, Effect, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { FreeOffer } from "#catalog/offers.ts";
import { isFreeVersion } from "#catalog/offers.ts";
import { readSubscriptionOwner } from "#customer/read.ts";
import { grantSubscription } from "#entitlement/grants.ts";
import type { InvalidGrant } from "#entitlement/grants.ts";
import type { InvalidAllowancePeriod } from "#entitlement/period.ts";
import type { SynzaSubscription, SynzaPlanFeature } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { SubscriptionConflict } from "./contracts.ts";
import type { StartResult, SubscriptionPaymentState } from "./contracts.ts";
import { commercialFields, matchesTerms, openSubscriptions } from "./terms.ts";
import type { Assignment, SubscriptionTerms, SubscriptionWithVersion } from "./terms.ts";

type Context = Pick<BillingContext, "tables">;

// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const activateFree = Effect.fnUntraced(function* (
  { tables }: Context,
  tx: JazzTransaction,
  customerId: string,
  { planVersion, inclusions }: FreeOffer,
  activatedAt: Date,
  source?: SynzaSubscription,
) {
  const assignment = yield* tx.insert(tables.synza_subscription, {
    customerId,
    planVersionId: planVersion.id,
    phase: "accepted",
    activatedAt,
    eligibility: "eligible",
  });
  yield* grantActivation(tx, tables, assignment, activatedAt, inclusions, source);
});

interface StartPosition<A> {
  readonly target: Assignment;
  readonly assignments: readonly SubscriptionWithVersion[];
  readonly state: SubscriptionPaymentState<A>;
}

// @lat: [[subscription#New subscriptions#Activation]]
/** Use this position only in the transaction that checks and records provider references. */
export const readStart = Effect.fnUntraced(function* <A>(
  ctx: Context,
  tx: JazzTransaction,
  terms: SubscriptionTerms,
  state: SubscriptionPaymentState<A>,
) {
  const { tables } = ctx;
  const { customerId, selectionId } = terms;
  // Only activation needs competitors. A delayed closure needs its original reservation.
  const subscriptions =
    state.status === "active"
      ? openSubscriptions(tables)
      : tables.synza_subscription.where({ id: selectionId, endedAt: null }).include({
          planVersion: tables.synza_plan_version.select("id", ...commercialFields),
        });
  const owner = Option.getOrUndefined(
    yield* readSubscriptionOwner(tx, tables, { id: customerId }, subscriptions),
  );
  const assignments = owner?.subscriptions ?? [];
  const target = assignments.find(
    (row): row is Assignment => row.id === selectionId && row.planVersion !== null,
  );
  if (
    !target ||
    !matchesTerms(target, terms) ||
    target.phase === "scheduled" ||
    (target.phase === "closed" && state.status !== "closed")
  )
    return yield* new SubscriptionConflict({ selectionId });
  const position: StartPosition<A> = { target, assignments, state };
  return position;
});

// @lat: [[storage#Acceptance composition]]
export const acceptStart = Effect.fnUntraced(function* <A>(
  ctx: Context,
  tx: JazzTransaction,
  position: StartPosition<A>,
): Effect.fn.Return<
  StartResult<A>,
  SubscriptionConflict | JazzError | InvalidGrant | InvalidAllowancePeriod
> {
  const { target, assignments, state } = position;
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  if (target.phase === "accepted") return { state: { status: "active" }, changed: undefined };
  if (target.phase === "closed") return { state, changed: undefined };
  const { id: selectionId, customerId, sourceAssignmentId, planVersion: version } = target;
  if (state.status === "closed")
    yield* tx.update(ctx.tables.synza_subscription, selectionId, { phase: "closed" });
  if (state.status !== "active") return { state, changed: undefined };

  // @lat: [[authorization#Host boundary]]
  const { groupId } = version;
  const source = assignments.find((row) => row.id === sourceAssignmentId);
  if (
    (sourceAssignmentId !== null &&
      (!source?.planVersion ||
        !isFreeVersion(source.planVersion) ||
        source.phase !== "accepted" ||
        !groupId ||
        source.planVersion.groupId !== groupId ||
        source.accessEndsAt)) ||
    assignments.some(
      (row) =>
        row.id !== selectionId && row.id !== sourceAssignmentId && conflictsWithPlan(row, version),
    )
  )
    return yield* new SubscriptionConflict({ selectionId });
  const activatedAt = yield* DateTime.nowAsDate;
  yield* activateSelection(ctx, tx, target, activatedAt, source);
  return { state, changed: customerId };
});

export function conflictsWithPlan(
  row: SubscriptionWithVersion,
  { planId, groupId }: { planId: string; groupId: string | null },
) {
  return (
    !row.planVersion ||
    row.planVersion.planId === planId ||
    (groupId !== null && row.planVersion.groupId === groupId)
  );
}

// @lat: [[subscription#New subscriptions#Activation]]
export const activateSelection = Effect.fnUntraced(function* (
  { tables }: Context,
  tx: JazzTransaction,
  target: SynzaSubscription,
  activatedAt: Date,
  source?: SynzaSubscription,
  accessEndsAt: Date | null = null,
) {
  yield* tx.update(tables.synza_subscription, target.id, {
    phase: "accepted",
    eligibility: "eligible",
    activatedAt,
    accessEndsAt,
  });
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: target.planVersionId }),
  );
  yield* grantActivation(tx, tables, target, activatedAt, inclusions, source);
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
const grantActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Context["tables"],
  assignment: SynzaSubscription,
  activatedAt: Date,
  inclusions: readonly SynzaPlanFeature[],
  source?: SynzaSubscription,
) {
  const { customerId, planVersionId, billingInterval, billingIntervalCount } = assignment;
  if (source) yield* tx.update(tables.synza_subscription, source.id, { endedAt: activatedAt });
  yield* grantSubscription(tx, tables, assignment, activatedAt, inclusions);
  // @lat: [[activity#Activity kinds]]
  yield* tx.insert(tables.synza_activity_log, {
    kind: source ? "subscription.replaced" : "subscription.activated",
    customerId,
    subscriptionId: assignment.id,
    planVersionId,
    recordedAt: activatedAt,
    effectiveAt: activatedAt,
    details: {
      ...(source && { sourceAssignmentId: source.id, sourcePlanVersionId: source.planVersionId }),
      ...(billingInterval && { interval: billingInterval, intervalCount: billingIntervalCount }),
    },
  });
});
