/* Establish assignment relationships before interpreting the requested commercial effect. */
import { Effect, Equal, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ReadMappings } from "#catalog/mappings.ts";
import {
  findEntry,
  InvalidOfferSelection,
  isFreeEntry,
  isFreeVersion,
  matchesRequestedCycle,
  publishedPlan,
  resolveCycle,
  resolveOffer,
} from "#catalog/offers.ts";
import { sameCycle } from "#catalog/prices.ts";
import type { CatalogEntry } from "#catalog/versions.ts";
import { MissingCustomer, readCustomerWithSubscriptions } from "#customer/read.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SubscriptionOperations } from "#setup/provider.ts";

import { compatibleChange } from "./change.ts";
import { SubscriptionConflict, SubscriptionUnknown } from "./contracts.ts";
import type { SubscribeInput } from "./contracts.ts";
import { assignedTerms, changeMappings, offerTerms, resolveTerms } from "./terms.ts";
import type {
  Assignment,
  RecurringTerms,
  SubscriptionTerms,
  SubscriptionWithVersion,
} from "./terms.ts";

// @lat: [[subscription#New subscriptions#Plan selection]]
export function assignmentPosition(
  rows: readonly SubscriptionWithVersion[],
  planId: string,
  entry?: CatalogEntry,
) {
  const conflict = new SubscriptionConflict({ planId });
  // A retained Plan can have moved Groups since publication. An ungrouped version stays ungrouped.
  let group = entry?.plan.group;
  for (const row of rows) {
    if (row.planVersion?.planId !== planId) continue;
    group = row.planVersion.groupId ?? undefined;
    if (row.phase === "accepted") break;
  }
  const phases: Partial<Record<"accepted" | "pending" | "scheduled", Assignment>> = {};
  for (const row of rows) {
    if (!hasVersion(row)) return Result.fail(conflict);
    if (row.planVersion.planId !== planId && (group == null || row.planVersion.groupId !== group))
      continue;
    if (row.phase === "closed" || phases[row.phase]) return Result.fail(conflict);
    phases[row.phase] = row;
  }
  const { accepted: current, pending, scheduled } = phases;
  const named = [current, pending, scheduled].find((row) => row?.planVersion.planId === planId);
  if (pending && current && pending.sourceAssignmentId !== current.id) return Result.fail(conflict);
  if (scheduled && (!current?.billingInterval || scheduled.sourceAssignmentId !== current.id))
    return Result.fail(conflict);
  if (
    current &&
    !current.billingInterval &&
    (!isFreeVersion(current.planVersion) ||
      current.accessEndsAt ||
      (!pending && rows.some((row) => row.sourceAssignmentId === current.id)))
  )
    return Result.fail(conflict);
  return Result.succeed({ named, current, pending, scheduled });
}
type Position = Result.Result.Success<ReturnType<typeof assignmentPosition>>;
function hasVersion(row: SubscriptionWithVersion): row is Assignment {
  return row.planVersion !== null;
}

// Only identity survives a rejected attempt. Never reuse its payment or transaction.
export interface Admission {
  nativeId: string | undefined;
  bound?: SelectionIdentity;
  selectedVersion?: string;
}

// @lat: [[authorization#Host boundary]]
export const readPosition = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "tables" | "catalog">,
  tx: JazzTransaction,
  input: SubscribeInput,
  identity: Admission,
) {
  const { customerId, planId } = input;
  const { tables, catalog } = ctx;
  const customer = Option.getOrUndefined(
    yield* readCustomerWithSubscriptions(tx, tables, customerId),
  );
  if (!customer)
    return yield* identity.nativeId === undefined
      ? new MissingCustomer({ customerId })
      : new SubscriptionConflict({ planId });
  const entry = findEntry(catalog, planId);
  const position = yield* Effect.fromResult(
    assignmentPosition(customer.subscriptions, planId, entry),
  );
  if (!bindPosition(identity, customer.id, position, input))
    return yield* new SubscriptionConflict({ planId });
  return { ...position, customer, entry, identity };
});
export type PlanPosition = Effect.Success<ReturnType<typeof readPosition>>;

// @lat: [[subscription#Subscription command decisions]]
export const evaluateSelection = Effect.fnUntraced(function* <A, E>(
  ctx: Pick<BillingContext, "tables" | "catalog"> & {
    provider: {
      catalog: BillingContext["provider"]["catalog"];
      subscription: SubscriptionOperations<A, E>;
    };
  },
  tx: JazzTransaction,
  position: PlanPosition,
  input: SubscribeInput,
) {
  const { named, current, pending, scheduled, entry, identity } = position;
  const { planId, interval, intervalCount, forceCheckout } = input;
  const conflict = new SubscriptionConflict({ planId });
  const paid = current?.billingInterval ? current : undefined;
  const free = named ? isFreeVersion(named.planVersion) : entry && isFreeEntry(entry);
  if (free && (interval !== undefined || intervalCount !== undefined || forceCheckout))
    return yield* new InvalidOfferSelection({ planId });
  if (current && current === named && (!paid || matchesRequestedCycle(current, input))) {
    if (pending || scheduled || current.accessEndsAt) return yield* conflict;
    if (paid) yield* checkExecution(ctx.provider.subscription, tx, paid.id);
    return { kind: "unchanged" } as const;
  }
  if (paid && free) {
    if (pending?.billingInterval) return yield* conflict;
    const freeVersionId =
      named?.planVersionId ?? (yield* publishedPlan(tx, ctx.tables, planId, entry)).version.id;
    if (!bindVersion(identity, freeVersionId)) return yield* conflict;
    return {
      kind: "end",
      source: paid,
      planId,
      freeVersionId,
      scheduledChangeId: scheduled?.billingInterval ? scheduled.id : undefined,
    } as const;
  }
  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const future = pending ?? scheduled;
  const existing =
    future?.billingInterval &&
    future.planVersion.planId === planId &&
    matchesRequestedCycle(future, input)
      ? future
      : undefined;
  if (!paid && pending?.timing === "immediate" && pending.planVersion.planId === planId)
    return yield* new SubscriptionUnknown();
  if (pending && !existing) return yield* conflict;
  if (paid) {
    if (!existing && (forceCheckout || (!named && !entry))) return yield* conflict;
    if (existing && named === paid && existing.planVersionId !== paid.planVersionId)
      return yield* conflict;
    return yield* resolveChange(ctx, tx, paid, input, existing, position);
  }
  if (existing) {
    if (!bindVersion(identity, existing.planVersionId)) return yield* conflict;
    return { kind: "continue", selection: existing } as const;
  }
  const offer = yield* resolveOffer(tx, ctx, input, entry);
  const version = offer.kind === "free" ? offer.planVersion : offer.version;
  if (!bindVersion(identity, version.id)) return yield* conflict;
  if (offer.kind === "free") return offer;
  return { kind: "start", terms: offerTerms(offer, ctx.catalog.currency) } as const;
});
export type Selection = Effect.Success<ReturnType<typeof evaluateSelection>>;

// @lat: [[subscription#Change a Plan#Change timing]]
const resolveChange = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "tables"> & {
    provider: { catalog: { mappings: ReadMappings } };
  },
  tx: JazzTransaction,
  current: Assignment,
  input: SubscribeInput,
  existing: Assignment | undefined,
  { entry, scheduled, identity }: PlanPosition,
) {
  const { planId } = input;
  const conflict = new SubscriptionConflict({ planId });
  const mappings = changeMappings(ctx.provider.catalog.mappings);
  const { terms: source, amountCents } = yield* assignedTerms(tx, current, mappings);
  let target: RecurringTerms | SubscriptionTerms;
  let immediate: boolean;
  if (existing) {
    target = yield* resolveTerms(ctx, tx, existing, mappings);
    immediate = existing.phase === "pending" && existing.timing === "immediate";
  } else {
    const version = current.planVersion;
    const samePlan = version.planId === planId;
    const offer = samePlan
      ? yield* resolveCycle(tx, ctx, current, input, mappings)
      : yield* resolveOffer(tx, ctx, input, entry, mappings);
    if (offer.kind !== "recurring" || !compatibleChange(version, offer.version))
      return yield* conflict;
    immediate =
      !samePlan && sameCycle(source, offer) && BigInt(offer.amountCents) > BigInt(amountCents);
    target = offerTerms(offer, source.currency);
  }
  if (immediate && (scheduled || (!existing && current.accessEndsAt))) return yield* conflict;
  const previous =
    immediate || !scheduled
      ? undefined
      : existing || !scheduled.billingInterval
        ? { selectionId: scheduled.id }
        : yield* resolveTerms(ctx, tx, scheduled, mappings);
  if (!bindVersion(identity, target.planVersionId)) return yield* conflict;
  if (immediate)
    return {
      kind: "change",
      timing: "immediate",
      current,
      planId,
      request: { source, target },
    } as const;
  return {
    kind: "change",
    timing: "periodEnd",
    current,
    planId,
    withdraw: !!(current.accessEndsAt || (scheduled && scheduled !== existing)),
    request: {
      source,
      target,
      previous,
      cutoff: current.accessEndsAt,
      boundary: existing?.boundaryAt,
    },
  } as const;
});

// A concurrent activation can also make a retry a no-op after route selection.
export const checkExecution = Effect.fnUntraced(function* <A, E>(
  { hasConflictingExecution }: SubscriptionOperations<A, E>,
  tx: JazzTransaction,
  id: string,
) {
  if (hasConflictingExecution && (yield* hasConflictingExecution(tx, id)))
    return yield* new SubscriptionUnknown();
});

function bindVersion(identity: Admission, versionId: string) {
  identity.selectedVersion ??= versionId;
  return identity.selectedVersion === versionId;
}

// @lat: [[authorization#Host boundary]]
function selectionIdentity({ current, pending, scheduled }: Position) {
  return {
    sourceId: current?.id,
    version: current?.planVersionId,
    interval: current?.billingInterval,
    count: current?.billingIntervalCount,
    cutoff: current?.accessEndsAt?.getTime(),
    pendingId: pending?.id,
    scheduledId: scheduled?.id,
  };
}
type SelectionIdentity = ReturnType<typeof selectionIdentity>;
export function bindPosition(
  identity: Admission,
  customerId: string,
  position: Position,
  subscribe?: SubscribeInput,
) {
  const next = selectionIdentity(position);
  identity.nativeId ??= customerId;
  if (identity.nativeId !== customerId) return false;
  if (
    identity.bound &&
    !Equal.equals(identity.bound, next) &&
    !(subscribe && continuesStart(identity, position, subscribe, next))
  )
    return false;
  identity.bound = next;
  return true;
}

// Only an identical Free activation, the inspected Start, or a matching new reservation can win.
function continuesStart(
  { bound, selectedVersion }: Admission,
  { current, pending, scheduled }: Position,
  input: SubscribeInput,
  next: SelectionIdentity,
) {
  if (!bound || bound.interval || !selectedVersion || scheduled) return false;
  if (pending)
    return (
      !bound.pendingId &&
      Equal.equals(bound, { ...next, pendingId: undefined }) &&
      pending.planVersionId === selectedVersion &&
      pending.sourceAssignmentId === (bound.sourceId ?? null) &&
      pending.timing !== "immediate" &&
      matchesRequestedCycle(pending, input)
    );
  return (
    current?.planVersionId === selectedVersion &&
    !current.accessEndsAt &&
    (bound.pendingId
      ? current.id === bound.pendingId && matchesRequestedCycle(current, input)
      : !current.billingInterval)
  );
}
