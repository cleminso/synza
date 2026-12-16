/* Resolve the Customer, occupied Plans and permitted source for a subscription selection. */
import { Data, Effect, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { Plan } from "#catalog/declarations.ts";
import { selectFreeDefaults } from "#catalog/selection.ts";
import type {
  app,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

// A transaction retry must not follow a reused public ID to a different Customer.
export const selectionCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_customer">,
  customerId: string,
  bound: Option.Option<string>,
) {
  const owner = yield* tx.one(tables.synza_customer.where({ customerId }));
  if (Option.isSome(bound) && (Option.isNone(owner) || owner.value.id !== bound.value))
    return yield* new ChangedCustomer({ customerId });
  return yield* Effect.fromOption(owner, () => new MissingCustomer({ customerId }));
});

// @lat: [[customer#Free defaults]]
export const vacantDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_subscription" | "synza_plan_version" | "synza_plan_feature">,
  customerId: Option.Option<string>,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const offers = yield* selectFreeDefaults(tx, tables, declarations, currency);
  if (!offers.length || Option.isNone(customerId)) return offers;
  const occupied = yield* occupiedPlans(tx, tables, customerId.value);
  const plans = new Set(occupied.map(({ version }) => version.planId));
  const groups = new Set(occupied.map(({ version }) => version.groupId));
  return offers.filter(
    ({ plan }) => !plans.has(plan.id) && !(plan.group && groups.has(plan.group)),
  );
});

// @lat: [[subscription#New subscriptions#Plan selection]]
export const occupiedPlans = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_subscription">,
  customerId: string,
) {
  const rows = yield* tx.all(
    tables.synza_subscription.where({ customerId }).include({ planVersion: true }),
  );
  const occupied = [];
  for (const row of rows) {
    if (row.phase === "closed" || row.endedAt !== null) continue;
    if (!row.planVersion)
      return yield* new MissingAssignmentTerms({ planVersionId: row.planVersionId });
    occupied.push({ subscription: row, version: row.planVersion });
  }
  return occupied;
});

export type Occupied = Effect.Success<ReturnType<typeof occupiedPlans>>;

export interface StartTerms {
  readonly subscriptionId: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly interval: "month" | "year";
  readonly intervalCount: number;
  readonly currency: Currency;
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function matchesSelection(target: SynzaSubscription, terms: StartTerms) {
  return (
    target.id === terms.subscriptionId &&
    target.customerId === terms.customerId &&
    target.planVersionId === terms.planVersionId &&
    target.sourceAssignmentId === terms.sourceAssignmentId &&
    target.billingInterval === terms.interval &&
    target.billingIntervalCount === terms.intervalCount &&
    target.timing === "immediate"
  );
}

// @lat: [[subscription#Select the current Plan]]
export function isCurrentStart(target: SynzaSubscription, hasSuccessor: boolean) {
  return target.phase === "accepted" && !!target.activatedAt && !target.endedAt && !hasSuccessor;
}

// @lat: [[subscription#Select the current Plan]]
export function currentStart(occupied: Occupied, { subscription, version }: Occupied[number]) {
  const hasSuccessor = occupied.some(
    ({ subscription: other }) => other.sourceAssignmentId === subscription.id,
  );
  return subscription.accessEndsAt || !isCurrentStart(subscription, hasSuccessor)
    ? Effect.fail(new StartConflict({ planId: version.planId }))
    : Effect.succeed({ _tag: "Current", subscriptionId: subscription.id } as const);
}

// @lat: [[subscription#New subscriptions#Plan selection]]
export function verifySource(
  occupied: Occupied,
  { subscription, version }: Occupied[number],
  currency: Currency,
) {
  const others = occupied.filter((row) => row.subscription.id !== subscription.id);
  const source = startSource(others, version.planId, version.groupId, currency);
  if (Result.isFailure(source)) return source;
  if (
    Option.getOrNull(Option.map(source.success, (row) => row.id)) !==
    subscription.sourceAssignmentId
  )
    return Result.fail(new StartConflict({ planId: version.planId }));
  return source;
}

export function startSource(
  occupied: Occupied,
  planId: string,
  group: string | null,
  currency: Currency | null,
) {
  let source = Option.none<SynzaSubscription>();
  for (const { subscription, version } of occupied) {
    if (
      currency &&
      subscription.phase !== "pending" &&
      version.priceCurrency &&
      version.priceCurrency !== currency
    )
      return Result.fail(new StartConflict({ planId }));
    if (version.planId === planId) return Result.fail(new StartConflict({ planId }));
    if (group === null || version.groupId !== group) continue;
    if (
      Option.isSome(source) ||
      subscription.phase !== "accepted" ||
      version.prices !== null ||
      subscription.accessEndsAt
    )
      return Result.fail(new StartConflict({ planId }));
    source = Option.some(subscription);
  }
  return Result.succeed(source);
}

export class StartConflict extends Data.TaggedError("StartConflict")<{ planId: string }> {}
export class MissingAssignmentTerms extends Data.TaggedError("MissingAssignmentTerms")<{
  planVersionId: string;
}> {}
class MissingCustomer extends Data.TaggedError("MissingCustomer")<{ customerId: string }> {}
class ChangedCustomer extends Data.TaggedError("ChangedCustomer")<{ customerId: string }> {}
