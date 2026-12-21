/* Decide Subscription commands from the Customer's commitments and selected terms. */
import { Option, Result, Unify } from "effect";

import { SynzaError } from "#api/publicError.ts";
import { isPriceList } from "#catalog/declarations.ts";
import type { Price } from "#catalog/declarations.ts";
import { sameBillingChoice } from "#catalog/versions.ts";
import type { CatalogEntry } from "#catalog/versions.ts";
import type { Customer } from "#customer/read.ts";
import type { SynzaCustomer, SynzaPlanVersion } from "#jazz/bindings/jazz.generated.ts";

import type { SubscribeInput } from "./api.ts";
import { occupiesPlanOrGroup } from "./read.ts";
import type { Commitment } from "./read.ts";

export type SubscribeContext = {
  readonly input: SubscribeInput;
  readonly entry: CatalogEntry | undefined;
  readonly selections: readonly Commitment[];
} & (
  | { readonly owner: SynzaCustomer; readonly profile: undefined }
  | { readonly owner: SynzaCustomer; readonly profile: Customer }
  | { readonly owner: undefined; readonly profile: Customer }
);

// @lat: [[subscription#Subscription command decisions]]
export const selectPlan = Unify.unify(function (
  { input, selections, entry }: SubscribeContext,
  original: Readonly<SelectionIdentity>,
) {
  const matches = selections.filter((row) => row.planVersion.planId === input.planId);
  const same =
    matches.find(
      (row) =>
        (row.billingInterval === input.interval ||
          (!input.interval &&
            isPriceList(row.planVersion.prices) &&
            row.planVersion.prices.length === 1)) &&
        row.billingIntervalCount === (input.intervalCount ?? 1),
    ) ??
    matches.find((row) => row.phase === "accepted") ??
    matches.find((row) => row.phase !== "scheduled" || !row.planVersion.prices);
  // A different cycle can replace the scheduled target, not start it in a new Group.
  if (!same && matches.length && matches[0].planVersion.groupId !== entry?.plan.group)
    return Result.fail(new SynzaError("CONFLICT"));

  // A competing selection may continue the same purchase, not change its source or terms.
  const { continuation, paid, source, end } = original;
  if (end && !selections.some((row) => row.id === end.sourceId))
    return Result.fail(new SynzaError("CONFLICT"));
  if (continuation && same?.id !== continuation) return Result.fail(new SynzaError("CONFLICT"));
  if (
    same &&
    paid &&
    (same.planVersionId !== paid.version.id ||
      same.billingInterval !== paid.interval ||
      same.billingIntervalCount !== paid.intervalCount ||
      (source && same.sourceAssignmentId !== Option.getOrNull(source)))
  )
    return Result.fail(new SynzaError("CONFLICT"));

  if (same && same.planVersion.prices !== null) return continuePaid(input, selections, same);
  if (!same && entry?.plan.prices) {
    const cycle = paid ?? choice(entry.plan.prices, input);
    if (!cycle) return Result.fail(new SynzaError("INVALID_INPUT"));
    return Result.succeed({ kind: "paid", entry, cycle } as const);
  }
  return selectFree(input, selections, same, entry, original);
});

// @lat: [[subscription#Change a Plan#Change timing]]
export const selectPaidOperation = Unify.unify(function (
  input: SubscribeInput,
  selections: readonly Commitment[],
  target: PaidTerms,
  originalSource: Option.Option<string> | undefined,
) {
  const { version, interval, intervalCount, amountCents } = target;
  const group = version.groupId;
  if (
    selections.some(
      (row) =>
        row.planVersion.priceCurrency && row.planVersion.priceCurrency !== version.priceCurrency,
    )
  )
    return Result.fail(new SynzaError("CONFLICT"));

  const source = paidAssignment(selections, group);
  if (!source) {
    const free = replacementSource(selections, group, originalSource);
    if (Result.isFailure(free)) return Result.fail(free.failure);
    return Result.succeed({ kind: "start", source: free.success } as const);
  }

  if (input.forceCheckout) return Result.fail(new SynzaError("INVALID_INPUT"));
  if (
    (originalSource && Option.getOrNull(originalSource) !== source.id) ||
    selections.some(
      (row) =>
        row.id !== source.id &&
        !(row.sourceAssignmentId === source.id && row.phase === "scheduled") &&
        (row.sourceAssignmentId === source.id || occupiesPlanOrGroup(row, input.planId, group)),
    ) ||
    !isPriceList(source.planVersion.prices)
  )
    return Result.fail(new SynzaError("CONFLICT"));

  const from = source.planVersion.prices.find(
    (p) => p.interval === source.billingInterval && p.intervalCount === source.billingIntervalCount,
  );
  if (!from) return Result.fail(new SynzaError("CONFLICT"));
  const sameCycle =
    interval === source.billingInterval && intervalCount === source.billingIntervalCount;
  const upgrade = sameCycle && BigInt(amountCents) > BigInt(from.amountCents);
  const timing = upgrade ? "immediate" : "periodEnd";
  return Result.succeed({ kind: "replace", source, sameCycle, timing } as const);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function selectRenewal(
  selections: readonly Commitment[],
  source: Commitment,
  requestedVersionId?: string,
) {
  if (!source.activatedAt || !source.billingInterval)
    return Result.fail(new SynzaError("CONFLICT"));
  const { groupId } = source.planVersion;
  let current;
  let hasReplacement = false;
  for (const row of selections) {
    if (row.id === source.id) continue;
    if (row.sourceAssignmentId !== source.id) {
      if (groupId !== null && row.planVersion.groupId === groupId)
        return Result.fail(new SynzaError("CONFLICT"));
      continue;
    }

    const { id, phase, timing } = row;
    if (row.planVersion.prices === null) {
      if (
        current ||
        (phase !== "pending" && phase !== "scheduled") ||
        (requestedVersionId && row.planVersionId !== requestedVersionId)
      )
        return Result.fail(new SynzaError("CONFLICT"));
      current = { id, phase };
      continue;
    }

    if (
      hasReplacement ||
      !(
        (phase === "pending" && timing === "immediate" && !requestedVersionId) ||
        (phase === "scheduled" && timing === "periodEnd")
      )
    )
      return Result.fail(new SynzaError("CONFLICT"));
    hasReplacement = true;
  }
  return Result.succeed({ current, requestedVersionId });
}

// @lat: [[subscription#Change the billing cycle]]
function continuePaid(input: SubscribeInput, selections: readonly Commitment[], same: Commitment) {
  const { prices } = same.planVersion;
  if (!isPriceList(prices)) return Result.fail(new SynzaError("INTERNAL_ERROR"));
  const cycle = choice(prices, input);
  const changes = selections.filter((row) => row.sourceAssignmentId === same.id);
  if (!cycle || changes.some((row) => row.phase !== "scheduled"))
    return Result.fail(new SynzaError("CONFLICT"));

  if (
    cycle.interval !== same.billingInterval ||
    cycle.intervalCount !== same.billingIntervalCount
  ) {
    if (same.phase !== "accepted") return Result.fail(new SynzaError("CONFLICT"));
    if (input.forceCheckout) return Result.fail(new SynzaError("INVALID_INPUT"));
    return Result.succeed({ kind: "cycle", same, prices, cycle } as const);
  }

  // @lat: [[subscription#Select the current Plan]]
  if (same.accessEndsAt || changes.length) return Result.fail(new SynzaError("CONFLICT"));
  if (same.phase === "accepted") return Result.succeed({ kind: "assigned", same } as const);
  if (same.timing && same.sourceAssignmentId)
    return Result.succeed({
      kind: "continueChange",
      same,
      sourceId: same.sourceAssignmentId,
      timing: same.timing,
    } as const);
  return Result.succeed({ kind: "continueStart", same } as const);
}

// @lat: [[subscription#Cancel and move to Free]]
function selectFree(
  input: SubscribeInput,
  selections: readonly Commitment[],
  same: Commitment | undefined,
  entry: CatalogEntry | undefined,
  original: SelectionIdentity,
) {
  if (input.interval || input.intervalCount || input.forceCheckout)
    return Result.fail(new SynzaError("INVALID_INPUT"));
  const paid = paidAssignment(selections, same ? same.planVersion.groupId : entry?.plan.group);
  const { source, end } = original;
  if (paid) {
    if (
      (source && Option.getOrNull(source) !== paid.id) ||
      (end && end.sourceId !== paid.id) ||
      (same && same.sourceAssignmentId !== paid.id)
    )
      return Result.fail(new SynzaError("CONFLICT"));
    return Result.succeed({
      kind: "end",
      authorization: { action: "cancel", planId: paid.planVersion.planId },
      paid,
      versionId: end?.versionId ?? same?.planVersionId,
    } as const);
  }
  if (end) return Result.fail(new SynzaError("CONFLICT"));
  if (!same) return Result.succeed({ kind: "free" } as const);
  if (!available(same, selections)) return Result.fail(new SynzaError("CONFLICT"));
  return Result.succeed({ kind: "freeAssigned", same } as const);
}

function paidAssignment(selections: readonly Commitment[], group: string | null | undefined) {
  if (!group) return;
  return selections.find(
    (row) =>
      row.phase === "accepted" &&
      row.planVersion.groupId === group &&
      row.planVersion.prices !== null,
  );
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
function choice(prices: readonly Price[], input: SubscribeInput) {
  const interval = input.interval ?? (prices.length === 1 ? prices[0].interval : undefined);
  const intervalCount = input.intervalCount ?? 1;
  if (!interval || interval === "once") return;
  const requested = { interval, intervalCount };
  const price = prices.find((price) => sameBillingChoice(price, requested));
  if (price && price.interval !== "once") return price;
}

// @lat: [[subscription#Subscription command decisions]]
export function replacementSource(
  selections: readonly Commitment[],
  groupId: string | null,
  originalSource: Option.Option<string> | undefined,
) {
  const source =
    groupId === null ? undefined : selections.find((row) => row.planVersion.groupId === groupId);
  return (originalSource && source?.id !== Option.getOrUndefined(originalSource)) ||
    (source && !available(source, selections))
    ? Result.fail(new SynzaError("CONFLICT"))
    : Result.succeed(source);
}

function available(source: Commitment, selections: readonly Commitment[]) {
  const { groupId, planId, prices } = source.planVersion;
  return (
    source.phase === "accepted" &&
    prices === null &&
    source.accessEndsAt === null &&
    !selections.some(
      (row) =>
        row.id !== source.id &&
        (row.sourceAssignmentId === source.id || occupiesPlanOrGroup(row, planId, groupId)),
    )
  );
}

export type PaidContinuation = Result.Result.Success<ReturnType<typeof continuePaid>>;

export type RecurringPrice = Exclude<Price, { interval: "once" }>;
type PaidTerms = RecurringPrice & { version: SynzaPlanVersion; priceId: string };

export type SelectionIdentity = {
  customerId?: string;
  source?: Option.Option<string>;
  paid?: PaidTerms;
  continuation?: string;
  end?: { sourceId: string; versionId: string };
};
