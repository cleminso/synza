/* Establish assignment relationships before interpreting the requested commercial effect. */
import { DateTime, Effect, Equal, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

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
import type { RecurringPrice } from "#catalog/offers.ts";
import { sameCycle } from "#catalog/prices.ts";
import type { CatalogEntry } from "#catalog/versions.ts";
import { MissingCustomer, readCustomerWithSubscriptions } from "#customer/read.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SubscriptionOperations } from "#setup/provider.ts";

import { activateFree } from "./activation.ts";
import { compatibleChange } from "./change.ts";
import { SubscriptionConflict, SubscriptionUnknown } from "./contracts.ts";
import type { SubscribeInput } from "./contracts.ts";
import { changeMappings, hasVersion, isConfirmedSelection, retainedPrice } from "./terms.ts";
import type { VersionedSubscription, SubscriptionWithVersion } from "./terms.ts";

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
  const phases: Partial<Record<"accepted" | "pending" | "scheduled", VersionedSubscription>> = {};
  for (const row of rows) {
    if (!hasVersion(row)) return Result.fail(conflict);
    if (row.planVersion.planId !== planId && (group == null || row.planVersion.groupId !== group))
      continue;
    if (
      row.phase === "closed" ||
      phases[row.phase] ||
      (row.phase !== "pending" && !isConfirmedSelection(row))
    )
      return Result.fail(conflict);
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
  const paidChange = scheduled?.billingInterval ? scheduled : undefined;
  return Result.succeed({ named, current, pending, scheduled, paidChange });
}
type Position = Result.Result.Success<ReturnType<typeof assignmentPosition>>;

// Only identity survives a rejected attempt. Never reuse its payment or transaction.
export interface Admission {
  synzaCustomerId: string | undefined;
  bound?: SelectionIdentity;
  selectedVersion?: string;
}

// @lat: [[authorization#Host boundary]]
export const decide = Effect.fnUntraced(function* <A, E>(
  ctx: Pick<BillingContext, "tables" | "catalog"> & {
    provider: {
      catalog: BillingContext["provider"]["catalog"];
      subscription: SubscriptionOperations<A, E>;
    };
  },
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
    return yield* identity.synzaCustomerId === undefined
      ? new MissingCustomer({ customerId })
      : new SubscriptionConflict({ planId });
  const entry = findEntry(catalog, planId);
  const position = yield* Effect.fromResult(
    assignmentPosition(customer.subscriptions, planId, entry),
  );
  const conflict = new SubscriptionConflict({ planId });
  if (!bindPosition(identity, customer.id, position, input)) return yield* conflict;

  // @lat: [[subscription#Subscription command decisions]]
  const { current, named, pending, scheduled } = position;
  const paid = current?.billingInterval ? current : undefined;
  const free = named ? isFreeVersion(named.planVersion) : entry && isFreeEntry(entry);
  if (
    free &&
    (input.interval !== undefined || input.intervalCount !== undefined || input.forceCheckout)
  )
    return yield* new InvalidOfferSelection({ planId });
  if (current && current === named && (!paid || matchesRequestedCycle(current, input))) {
    if (pending || scheduled || current.accessEndsAt) return yield* conflict;
    if (paid) {
      const check = ctx.provider.subscription.hasConflictingExecution;
      if (check && (yield* check(tx, paid.id))) return yield* new SubscriptionUnknown();
    }
    return { kind: "unchanged" } as const;
  }
  if (paid && free) {
    if (pending?.billingInterval) return yield* conflict;
    const freeVersionId =
      named?.planVersionId ?? (yield* publishedPlan(tx, tables, planId, entry)).version.id;
    if (!bindVersion(identity, freeVersionId)) return yield* conflict;
    return {
      kind: "end",
      action: "cancel",
      source: paid,
      scheduledChangeId: position.paidChange?.id,
      freeVersionId,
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
  if (!paid) {
    if (existing) {
      if (!bindVersion(identity, existing.planVersionId)) return yield* conflict;
      const price = yield* retainedPrice(tx, existing, ctx.provider.catalog.mappings);
      return { kind: "start", customer, source: current, price, pending: existing } as const;
    }
    // Free selection must not access the provider.
    const offer = yield* resolveOffer(tx, tables, input, entry, (reads, versionId) =>
      ctx.provider.catalog.mappings(reads, versionId),
    );
    if (offer.kind === "free") {
      if (!bindVersion(identity, offer.planVersion.id)) return yield* conflict;
      const occurrence = yield* activateFree(
        ctx,
        tx,
        customer,
        offer,
        yield* DateTime.nowAsDate,
        current,
      );
      return { kind: "free", occurrence } as const;
    }
    if (!bindVersion(identity, offer.planVersionId)) return yield* conflict;
    return { kind: "start", customer, source: current, price: offer, pending: undefined } as const;
  }

  // @lat: [[subscription#Change a Plan#Change timing]]
  if (!existing && (input.forceCheckout || (!named && !entry))) return yield* conflict;
  if (existing && named === paid && existing.planVersionId !== paid.planVersionId)
    return yield* conflict;
  const mappings = changeMappings(ctx.provider.catalog.mappings);
  const source = { row: paid, price: yield* retainedPrice(tx, paid, mappings) };
  const samePlan = paid.planVersion.planId === planId;
  let target: RecurringPrice;
  if (existing) target = yield* retainedPrice(tx, existing, mappings);
  else if (samePlan) target = yield* resolveCycle(tx, paid, input, mappings);
  else {
    const offer = yield* resolveOffer(tx, tables, input, entry, mappings);
    if (offer.kind !== "recurring" || !compatibleChange(paid.planVersion, offer.version))
      return yield* conflict;
    target = offer;
  }
  if (!bindVersion(identity, target.planVersionId)) return yield* conflict;
  const immediate = existing
    ? existing.timing === "immediate" && existing.phase === "pending"
    : !samePlan &&
      sameCycle(source.price, target) &&
      BigInt(target.unitAmountCents) > BigInt(source.price.unitAmountCents);
  const selection = existing
    ? ({ continuing: true, source, target: { row: existing, price: target } } as const)
    : ({ continuing: false, source, target } as const);
  if (immediate) {
    if (scheduled || (!existing && paid.accessEndsAt)) return yield* conflict;
    return { kind: "upgrade", ...selection } as const;
  }
  const schedule = {
    kind: "schedule",
    previousId: scheduled?.id,
    withdrawsIntent: !!(paid.accessEndsAt || (scheduled && scheduled !== existing)),
  } as const;
  if (selection.continuing) return { ...schedule, ...selection };
  const prior = position.paidChange;
  return {
    ...schedule,
    ...selection,
    prior: prior ? { row: prior, price: yield* retainedPrice(tx, prior, mappings) } : undefined,
  };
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
  synzaCustomerId: string,
  position: Position,
  subscribe?: SubscribeInput,
) {
  const next = selectionIdentity(position);
  identity.synzaCustomerId ??= synzaCustomerId;
  if (identity.synzaCustomerId !== synzaCustomerId) return false;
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
