/* Accept assignments, allowances and Activity in the caller's transaction. */
import { DateTime, Effect, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { occurrenceIdentity } from "#api/notifications.ts";
import type { SubscriptionOccurrence } from "#api/notifications.ts";
import type { FreeOffer, RecurringPrice } from "#catalog/offers.ts";
import { isFreeVersion } from "#catalog/offers.ts";
import { readSubscriptionOwner } from "#customer/read.ts";
import { grantSubscription } from "#entitlement/grants.ts";
import type { SynzaCustomer, SynzaPlanFeature } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { SubscriptionConflict } from "./contracts.ts";
import {
  commercialFields,
  matchesRecurringTerms,
  openSubscriptions,
  assignmentTerms,
} from "./terms.ts";
import type {
  VersionedSubscription,
  SubscriptionWithVersion,
  PricedSubscription,
} from "./terms.ts";

type Context = Pick<BillingContext, "tables">;
type StartReservation =
  | { readonly kind: "accepted" }
  | { readonly kind: "continue"; readonly row: VersionedSubscription }
  | {
      readonly kind: "created";
      readonly row: VersionedSubscription;
      readonly obligations: readonly SubscriptionWithVersion[];
    };

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const reserveStart = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  synzaCustomerId: string,
  source: VersionedSubscription | undefined,
  price: RecurringPrice,
  pendingId: string | undefined,
): Effect.fn.Return<StartReservation, JazzError | SubscriptionConflict> {
  const { tables } = ctx;
  const owner = Option.getOrUndefined(
    yield* readSubscriptionOwner(tx, tables, { id: synzaCustomerId }),
  );
  const version = Option.getOrUndefined(
    yield* tx.one(
      tables.synza_plan_version
        .where({ id: price.planVersionId })
        .select("id", ...commercialFields),
    ),
  );
  const conflict = new SubscriptionConflict({});
  if (!owner || !version || version.priceCurrency !== price.currency) return yield* conflict;
  const rows = owner.subscriptions;
  let winner: VersionedSubscription | undefined;
  for (const row of rows) {
    if (row.id === source?.id || !conflictsWithPlan(row, version)) continue;
    if (winner || !sameStart(row, source?.id ?? null, price)) return yield* conflict;
    winner = row;
  }
  if (pendingId !== undefined && winner?.id !== pendingId) return yield* conflict;
  if (winner?.phase === "accepted") {
    if (pendingId === undefined || winner.accessEndsAt) return yield* conflict;
    return { kind: "accepted" };
  }
  const current = rows.find((row) => row.id === source?.id);
  if (
    source &&
    (!current ||
      current.planVersionId !== source.planVersionId ||
      !freeSource(current, version.groupId))
  )
    return yield* conflict;
  if (winner) return { kind: "continue", row: winner } as const;
  const row = yield* tx.insert(tables.synza_subscription, {
    synzaCustomerId,
    planVersionId: price.planVersionId,
    phase: "pending",
    sourceAssignmentId: source?.id ?? null,
    billingInterval: price.interval,
    billingIntervalCount: price.intervalCount,
  });
  return {
    kind: "created",
    row: { ...row, planVersion: version },
    obligations: rows,
  } as const;
});

function sameStart(
  row: SubscriptionWithVersion,
  sourceId: string | null,
  price: RecurringPrice,
): row is VersionedSubscription {
  return (
    matchesRecurringTerms(row, price) &&
    row.sourceAssignmentId === sourceId &&
    row.timing === null &&
    row.phase !== "scheduled"
  );
}

function freeSource(
  row: SubscriptionWithVersion,
  groupId: string | null,
): row is VersionedSubscription {
  return (
    groupId !== null &&
    row.planVersion?.groupId === groupId &&
    isFreeVersion(row.planVersion) &&
    row.phase === "accepted" &&
    !row.accessEndsAt
  );
}

type StartDecision =
  | { readonly kind: "accepted" | "pending" }
  | { readonly kind: "closed"; readonly target: VersionedSubscription }
  | {
      readonly kind: "activate";
      readonly customer: Pick<SynzaCustomer, "id" | "customerId">;
      readonly target: VersionedSubscription;
      readonly source: VersionedSubscription | undefined;
    };

// @lat: [[subscription#New subscriptions#Activation]]
export const readStart = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  { row, price }: PricedSubscription,
  {
    payment,
    applied,
  }: { readonly payment: "satisfied" | "open" | "closed"; readonly applied: boolean },
): Effect.fn.Return<StartDecision, JazzError | SubscriptionConflict> {
  const { tables } = ctx;
  const { id: selectionId } = row;
  const activate = payment === "satisfied" && applied;
  const subscriptions = activate
    ? openSubscriptions(tables)
    : tables.synza_subscription.where({ id: selectionId, endedAt: null }).include({
        planVersion: tables.synza_plan_version.select("id", ...commercialFields),
      });
  const owner = Option.getOrUndefined(
    yield* readSubscriptionOwner(tx, tables, { id: row.synzaCustomerId }, subscriptions),
  );
  const rows = owner?.subscriptions ?? [];
  const target = rows.find((row) => row.id === selectionId);
  const conflict = new SubscriptionConflict({ selectionId });
  if (
    !owner ||
    !target ||
    !sameStart(target, row.sourceAssignmentId, price) ||
    (target.phase === "closed" && payment !== "closed")
  )
    return yield* conflict;
  if (target.phase === "accepted") return { kind: "accepted" } as const;
  if (payment === "closed") return { kind: "closed", target } as const;
  if (!activate) return { kind: "pending" } as const;
  const source = rows.find((row) => row.id === target.sourceAssignmentId);
  if (
    (target.sourceAssignmentId !== null && !source) ||
    (source && !freeSource(source, target.planVersion.groupId)) ||
    rows.some(
      (row) => row !== target && row !== source && conflictsWithPlan(row, target.planVersion),
    )
  )
    return yield* conflict;
  return { kind: "activate", customer: owner, target, source } as const;
});

// @lat: [[storage#Acceptance composition]]
export const acceptStart = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  decision: StartDecision,
) {
  switch (decision.kind) {
    case "accepted":
      return { status: "active", occurrences: [] } as const;
    case "closed":
      if (decision.target.phase !== "closed")
        yield* tx.update(ctx.tables.synza_subscription, decision.target.id, { phase: "closed" });
      return { status: "closed", occurrences: [] } as const;
    case "pending":
      return { status: "pending", occurrences: [] } as const;
    case "activate": {
      const occurrence = yield* activateSelection(
        ctx,
        tx,
        decision.customer,
        decision.target,
        yield* DateTime.nowAsDate,
        decision.source,
      );
      return { status: "active", occurrences: [occurrence] } as const;
    }
  }
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const activateFree = Effect.fnUntraced(function* (
  { tables }: Context,
  tx: JazzTransaction,
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  { planVersion, inclusions }: FreeOffer,
  activatedAt: Date,
  source?: VersionedSubscription,
) {
  const assignment = yield* tx.insert(tables.synza_subscription, {
    synzaCustomerId: customer.id,
    planVersionId: planVersion.id,
    phase: "accepted",
    activatedAt,
    eligibility: "eligible",
  });
  return yield* grantActivation(
    tx,
    tables,
    customer,
    { ...assignment, planVersion },
    activatedAt,
    inclusions,
    source,
  );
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
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  target: VersionedSubscription,
  activatedAt: Date,
  source?: VersionedSubscription,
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
  return yield* grantActivation(tx, tables, customer, target, activatedAt, inclusions, source);
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
const grantActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Context["tables"],
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  assignment: VersionedSubscription,
  activatedAt: Date,
  inclusions: readonly SynzaPlanFeature[],
  source?: VersionedSubscription,
) {
  const { planVersionId, billingInterval, billingIntervalCount } = assignment;
  if (source) yield* tx.update(tables.synza_subscription, source.id, { endedAt: activatedAt });
  yield* grantSubscription(tx, tables, assignment, activatedAt, inclusions);
  // @lat: [[activity#Activity kinds]]
  const activity = yield* tx.insert(tables.synza_activity_log, {
    kind: source ? "subscription.replaced" : "subscription.activated",
    synzaCustomerId: assignment.synzaCustomerId,
    subscriptionId: assignment.id,
    planVersionId,
    recordedAt: activatedAt,
    effectiveAt: activatedAt,
    details: {
      ...(source && { sourceAssignmentId: source.id, sourcePlanVersionId: source.planVersionId }),
      ...(billingInterval && { interval: billingInterval, intervalCount: billingIntervalCount }),
    },
  });
  const identity = occurrenceIdentity(activity, customer);
  const target = assignmentTerms(assignment);
  return source
    ? ({
        name: "subscription.replaced",
        payload: { ...identity, source: assignmentTerms(source), target, activatedAt },
      } satisfies SubscriptionOccurrence)
    : ({
        name: "subscription.activated",
        payload: { ...identity, assignment: target, activatedAt },
      } satisfies SubscriptionOccurrence);
});
