/* Bind each recurring agreement to its selected version and billing reference. */
import { Data, Effect, Option } from "effect";
import type { RowOf } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ReadMappings, PriceMapping } from "#catalog/mappings.ts";
import { resolveAssignedPrice } from "#catalog/offers.ts";
import type { RecurringPrice } from "#catalog/offers.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import { SubscriptionUnknown } from "./contracts.ts";

export const commercialFields = ["planId", "groupId", "prices", "priceCurrency"] as const;
export type SubscriptionWithVersion = RowOf<ReturnType<typeof openSubscriptions>>;
export type VersionedSubscription = SubscriptionWithVersion & {
  readonly planVersion: NonNullable<SubscriptionWithVersion["planVersion"]>;
};

type SubscriptionTables = Pick<typeof app, "synza_subscription" | "synza_plan_version">;
// @lat: [[webhook#Commercial occurrences]]
export function assignmentTerms(row: VersionedSubscription) {
  return selectionTerms(row, row.planVersion.planId);
}

export function selectionTerms<Id extends string | null>(row: SubscriptionWithVersion, planId: Id) {
  return {
    subscriptionId: row.id,
    planId,
    planVersionId: row.planVersionId,
    interval: row.billingInterval,
    intervalCount: row.billingIntervalCount,
  } as const;
}

export function openSubscriptions(tables: SubscriptionTables) {
  return tables.synza_subscription
    .where({ endedAt: null, phase: { in: ["accepted", "scheduled", "pending"] } })
    .include({ planVersion: tables.synza_plan_version.select("id", ...commercialFields) });
}

// @lat: [[customer#Customer summaries]]
export function currentSelections(tables: SubscriptionTables) {
  return tables.synza_subscription
    .where({ phase: { in: ["accepted", "scheduled"] }, endedAt: null })
    .include({ planVersion: tables.synza_plan_version.select("planId", "priceCurrency") });
}
type Selection = RowOf<ReturnType<typeof currentSelections>>;

// @lat: [[subscription#Assignment, commitment and decision]]
export function isConfirmedSelection(row: Selection): row is Selection & {
  planVersion: NonNullable<Selection["planVersion"]>;
} {
  if (!row.planVersion || row.endedAt) return false;
  const cycle =
    row.planVersion.priceCurrency === null
      ? row.billingInterval === null && row.billingIntervalCount === null
      : row.billingInterval !== null &&
        row.billingIntervalCount !== null &&
        row.billingIntervalCount > 0;
  return (
    cycle &&
    (row.phase === "accepted"
      ? row.activatedAt !== null && row.eligibility !== null
      : row.phase === "scheduled" && row.boundaryAt !== null)
  );
}

type TermsContext = { readonly tables: SubscriptionTables; readonly mappings: ReadMappings };

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const resolveScheduledChange = Effect.fnUntraced(function* (
  ctx: TermsContext,
  tx: JazzTransaction,
  source: SubscriptionWithVersion,
) {
  const { tables } = ctx;
  const rows = yield* tx.all(
    tables.synza_subscription
      .where({
        sourceAssignmentId: source.id,
        timing: "periodEnd",
        phase: { in: ["pending", "scheduled"] },
      })
      .include({ planVersion: tables.synza_plan_version.select("id", ...commercialFields) }),
  );
  const paid = rows.filter((row) => row.billingInterval !== null);
  const selection = paid.find((row) => row.phase === "pending") ?? paid[0];
  if (!selection) return;
  if (!selection.boundaryAt) return yield* new SubscriptionUnknown();
  const change = yield* resolveChange(ctx, tx, source, selection);
  return { ...change, boundary: selection.boundaryAt };
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const resolveChange = Effect.fnUntraced(function* (
  ctx: TermsContext,
  tx: JazzTransaction,
  assignment: SubscriptionWithVersion,
  selection: string | SubscriptionWithVersion,
) {
  const terms = { tables: ctx.tables, mappings: changeMappings(ctx.mappings) };
  const source = yield* resolveTerms(terms, tx, assignment);
  const target = yield* resolveTerms(terms, tx, selection);
  if (
    target.row.sourceAssignmentId !== assignment.id ||
    target.row.synzaCustomerId !== assignment.synzaCustomerId
  )
    return yield* new SubscriptionUnknown();
  return { source, target };
});

export type Change = Effect.Success<ReturnType<typeof resolveChange>>;

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const resolveTerms = Effect.fnUntraced(function* (
  { tables, mappings }: TermsContext,
  tx: JazzTransaction,
  selection: string | SubscriptionWithVersion,
) {
  let row: SubscriptionWithVersion;
  if (typeof selection === "string") {
    const stored = yield* tx.one(
      tables.synza_subscription.where({ id: selection }).include({
        planVersion: tables.synza_plan_version.select("id", ...commercialFields),
      }),
    );
    if (Option.isNone(stored)) return yield* new InvalidSubscription({ subscriptionId: selection });
    row = stored.value;
  } else row = selection;
  if (!hasVersion(row)) return yield* new InvalidSubscription({ subscriptionId: row.id });
  return { row, price: yield* retainedPrice(tx, row, mappings) };
});

export type PricedSubscription = Effect.Success<ReturnType<typeof resolveTerms>>;

export function hasVersion(row: SubscriptionWithVersion): row is VersionedSubscription {
  return row.planVersion !== null;
}

// @lat: [[subscription#New subscriptions#Plan selection]]
export function matchesRecurringTerms(
  row: SubscriptionWithVersion,
  price: RecurringPrice,
): row is VersionedSubscription {
  return (
    row.planVersion?.id === price.planVersionId &&
    row.planVersionId === price.planVersionId &&
    row.planVersion.priceCurrency === price.currency &&
    row.billingInterval === price.interval &&
    row.billingIntervalCount === price.intervalCount
  );
}

export const retainedPrice = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  row: SubscriptionWithVersion,
  mappings: ReadMappings,
) {
  const { billingInterval: interval, billingIntervalCount: intervalCount, planVersion } = row;
  if (!interval || !intervalCount || !planVersion || planVersion.id !== row.planVersionId)
    return yield* new InvalidSubscription({ subscriptionId: row.id });
  const price = yield* resolveAssignedPrice(tx, planVersion, { interval, intervalCount }, mappings);
  if (!price) return yield* new InvalidSubscription({ subscriptionId: row.id });
  return price;
});

export class InvalidSubscription extends Data.TaggedError("InvalidSubscription")<{
  subscriptionId: string;
}> {}

// A cycle switch can refer to the same version as source, target and previous intent.
// Scope the mapping reads to this decision, never to a connection or a later retry.
export function changeMappings(read: ReadMappings): ReadMappings {
  const versions = new Map<string, readonly PriceMapping[]>();
  return (tx, id) => {
    const rows = versions.get(id);
    if (rows) return Effect.succeed(rows);
    return read(tx, id).pipe(
      Effect.map((found) => {
        versions.set(id, found);
        return found;
      }),
    );
  };
}
