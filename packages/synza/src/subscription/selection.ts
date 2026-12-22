/* Decide Subscription commands from the Customer's commitments and selected terms. */
import { Result, Unify } from "effect";

import { SynzaError } from "#api/error.ts";
import {
  isUnpriced,
  matchesBillingCycle,
  recurringPrice,
  selectBillingCycle,
} from "#catalog/offers.ts";
import type { Price } from "#catalog/prices.ts";
import { declaredPlan } from "#catalog/versions.ts";
import type { Catalog, CatalogEntry } from "#catalog/versions.ts";
import type { Agreement, ReplacementTerms } from "#setup/provider.ts";

import type { SubscribeInput } from "./api.ts";
import { occupiesPlanOrGroup } from "./read.ts";
import type { Commitment } from "./read.ts";

// @lat: [[subscription#Subscription command decisions]]
export const selectPlan = Unify.unify(function (
  input: SubscribeInput,
  selections: readonly Commitment[],
  catalog: Catalog,
) {
  const matches = selections.filter((row) => row.planVersion.planId === input.planId);
  const same =
    matches.find((row) => matchesBillingCycle(row, input)) ??
    matches.find((row) => row.phase === "accepted") ??
    matches.find((row) => row.phase !== "scheduled" || isUnpriced(row.planVersion));
  const entry = same ? undefined : declaredPlan(catalog, input.planId);
  // A different cycle can replace the scheduled target, not start it in a new Group.
  if (!same && matches.length && matches[0].planVersion.groupId !== entry?.plan.group)
    return Result.fail(new SynzaError("CONFLICT"));

  const selected = selectBillingCycle(same?.planVersion ?? entry, input);
  if (Result.isFailure(selected)) return Result.fail(selected.failure);
  const choice = selected.success;
  if (!choice) {
    if (input.interval || input.intervalCount || input.forceCheckout)
      return Result.fail(new SynzaError("INVALID_INPUT"));
    const target = same ?? entry;
    if (!target) return Result.fail(new SynzaError("NOT_FOUND"));
    return selectFree(selections, target);
  }
  if (same) {
    // @lat: [[subscription#Select the current Plan]]
    const currentCycle = matchesBillingCycle(same, choice.cycle);
    if (
      selections.some(
        (row) => row.sourceAssignmentId === same.id && (currentCycle || row.phase !== "scheduled"),
      )
    )
      return Result.fail(new SynzaError("CONFLICT"));
    if (currentCycle) {
      if (same.accessEndsAt) return Result.fail(new SynzaError("CONFLICT"));
      return Result.succeed({ kind: "existing", same } as const);
    }
    // @lat: [[subscription#Change the billing cycle]]
    if (same.phase !== "accepted") return Result.fail(new SynzaError("CONFLICT"));
    if (input.forceCheckout) return Result.fail(new SynzaError("INVALID_INPUT"));
  }
  return Result.succeed({ kind: "paid", choice, assigned: same } as const);
});

export function matchesPurchase(row: Commitment, terms: PaidTerms, source: string | null) {
  return (
    row.planVersionId === terms.version.id &&
    matchesBillingCycle(row, terms) &&
    row.sourceAssignmentId === source
  );
}

// @lat: [[subscription#Change a Plan#Change timing]]
export function selectChange(
  forceCheckout: boolean | undefined,
  selections: readonly Commitment[],
  target: PaidTerms,
  assigned?: Commitment,
) {
  const { version, interval, intervalCount, amountCents } = target;
  const group = version.groupId;
  const source = assigned ?? paidAssignment(selections, group);
  if (!source) return Result.succeed(undefined);

  if (!assigned && forceCheckout) return Result.fail(new SynzaError("INVALID_INPUT"));
  const sameCycle = matchesBillingCycle(source, target);
  if (!assigned && source.planVersion.priceCurrency !== version.priceCurrency)
    return Result.fail(new SynzaError("CONFLICT"));
  const from = assigned ? undefined : recurringPrice(source);
  if (!assigned && !from) return Result.fail(new SynzaError("CONFLICT"));
  const terms: ReplacementTerms = {
    planId: version.planId,
    planVersionId: version.id,
    priceId: target.priceId,
    interval,
    intervalCount,
    sameCycle,
    timing:
      sameCycle && from && BigInt(amountCents) > BigInt(from.amountCents)
        ? "immediate"
        : "periodEnd",
  };
  return Result.succeed({ source, terms });
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function selectRenewal(
  selections: readonly Commitment[],
  source: Commitment,
  intent?: ReplacementTerms | Agreement["selection"]["requested"],
) {
  if (!source.activatedAt || !source.billingInterval)
    return Result.fail(new SynzaError("CONFLICT"));
  const { groupId } = source.planVersion;
  const requested = intent && "id" in intent ? intent : undefined;
  const changePlanId = intent && !requested ? intent.planId : undefined;
  let current;
  let replacementId;
  for (const row of selections) {
    if (row.id === source.id) continue;
    if (row.sourceAssignmentId !== source.id) {
      if (
        (groupId !== null && row.planVersion.groupId === groupId) ||
        row.planVersion.planId === changePlanId
      )
        return Result.fail(new SynzaError("CONFLICT"));
      continue;
    }

    const { id, phase, timing } = row;
    if (changePlanId && phase !== "scheduled") return Result.fail(new SynzaError("CONFLICT"));
    if (isUnpriced(row.planVersion)) {
      if (
        current ||
        (phase !== "pending" && phase !== "scheduled") ||
        (requested && row.planVersionId !== requested.id)
      )
        return Result.fail(new SynzaError("CONFLICT"));
      current = { id, phase };
      continue;
    }

    if (
      replacementId ||
      !(
        (phase === "pending" && timing === "immediate" && !requested) ||
        (phase === "scheduled" && timing === "periodEnd")
      )
    )
      return Result.fail(new SynzaError("CONFLICT"));
    replacementId = id;
  }
  return Result.succeed({
    assignmentId: source.id,
    customerId: source.customerId,
    interval: source.billingInterval,
    intervalCount: source.billingIntervalCount,
    cutoff: source.accessEndsAt?.getTime(),
    replacementId,
    selection: { current, requested },
  } satisfies Agreement);
}

// @lat: [[subscription#Cancel and move to Free]]
function selectFree(selections: readonly Commitment[], target: Commitment | CatalogEntry) {
  const declared = "plan" in target;
  const paid = paidAssignment(
    selections,
    declared ? target.plan.group : target.planVersion.groupId,
  );
  if (paid) {
    if (!declared && target.sourceAssignmentId !== paid.id)
      return Result.fail(new SynzaError("CONFLICT"));
    return Result.succeed({
      kind: "end",
      paid,
      target: declared ? target : target.planVersion,
    } as const);
  }
  if (declared) return Result.succeed({ kind: "free", entry: target } as const);
  if (!available(target, selections)) return Result.fail(new SynzaError("CONFLICT"));
  return Result.succeed({ kind: "existing", same: target } as const);
}

function paidAssignment(selections: readonly Commitment[], group: string | null | undefined) {
  if (!group) return;
  return selections.find(
    (row) =>
      row.phase === "accepted" && row.planVersion.groupId === group && !isUnpriced(row.planVersion),
  );
}

// @lat: [[subscription#Subscription command decisions]]
export function replacementSource(selections: readonly Commitment[], groupId: string | null) {
  const source =
    groupId === null ? undefined : selections.find((row) => row.planVersion.groupId === groupId);
  return source && !available(source, selections)
    ? Result.fail(new SynzaError("CONFLICT"))
    : Result.succeed(source);
}

function available(source: Commitment, selections: readonly Commitment[]) {
  const { groupId, planId } = source.planVersion;
  return (
    source.phase === "accepted" &&
    isUnpriced(source.planVersion) &&
    source.accessEndsAt === null &&
    !selections.some(
      (row) =>
        row.id !== source.id &&
        (row.sourceAssignmentId === source.id || occupiesPlanOrGroup(row, planId, groupId)),
    )
  );
}

export type PaidTerms = Exclude<Price, { interval: "once" }> & {
  version: Pick<Commitment["planVersion"], "id" | "planId" | "groupId" | "priceCurrency">;
  priceId: string;
};
