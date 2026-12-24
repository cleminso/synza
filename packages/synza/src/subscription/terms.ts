/* Bind each recurring agreement to its selected version and billing reference. */
import { Data, Effect, Option } from "effect";
import type { RowOf } from "jazz-tools";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { ReadMappings, PriceMapping } from "#catalog/mappings.ts";
import { resolveAssignedPrice } from "#catalog/offers.ts";
import type { RecurringOffer } from "#catalog/offers.ts";
import type { BillingCycle } from "#catalog/prices.ts";
import type { app, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

export interface RecurringTerms extends BillingCycle {
  readonly planVersionId: string;
  readonly priceId: string;
  readonly currency: string;
}

export interface SubscriptionTerms extends RecurringTerms {
  readonly selectionId: string;
  readonly customerId: string;
  readonly sourceAssignmentId: string | null;
}

export const commercialFields = ["planId", "groupId", "prices", "priceCurrency"] as const;
export type SubscriptionWithVersion = RowOf<ReturnType<typeof openSubscriptions>>;
export type Assignment = SubscriptionWithVersion & {
  readonly planVersion: NonNullable<SubscriptionWithVersion["planVersion"]>;
};

export function openSubscriptions(
  tables: Pick<typeof app, "synza_subscription" | "synza_plan_version">,
) {
  return tables.synza_subscription
    .where({ endedAt: null, phase: { in: ["accepted", "scheduled", "pending"] } })
    .include({ planVersion: tables.synza_plan_version.select("id", ...commercialFields) });
}

export function bindTerms(row: SynzaSubscription, terms: RecurringTerms): SubscriptionTerms {
  return {
    ...terms,
    selectionId: row.id,
    customerId: row.customerId,
    sourceAssignmentId: row.sourceAssignmentId,
  };
}

export function offerTerms(offer: RecurringOffer, currency: string): RecurringTerms {
  const { version, priceId, interval, intervalCount } = offer;
  return { planVersionId: version.id, priceId, interval, intervalCount, currency };
}

export function matchesTerms(row: SubscriptionWithVersion, terms: SubscriptionTerms) {
  return (
    row.customerId === terms.customerId &&
    row.planVersionId === terms.planVersionId &&
    row.billingInterval === terms.interval &&
    row.billingIntervalCount === terms.intervalCount &&
    row.planVersion?.priceCurrency === terms.currency &&
    row.sourceAssignmentId === terms.sourceAssignmentId
  );
}

type SubscriptionTables = Pick<typeof app, "synza_subscription" | "synza_plan_version">;

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const readScheduledChange = Effect.fnUntraced(function* (
  { tables }: { readonly tables: SubscriptionTables },
  tx: JazzTransaction,
  sourceAssignmentId: string,
): Effect.fn.Return<SubscriptionWithVersion | undefined, JazzError> {
  const rows = yield* tx.all(
    tables.synza_subscription
      .where({ sourceAssignmentId, timing: "periodEnd", phase: { in: ["pending", "scheduled"] } })
      .include({ planVersion: tables.synza_plan_version.select("id", ...commercialFields) }),
  );
  let scheduled: SubscriptionWithVersion | undefined;
  for (const row of rows) {
    if (!row.billingInterval) continue;
    if (row.phase === "pending") return row;
    scheduled ??= row;
  }
  return scheduled;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const resolveTerms = Effect.fnUntraced(function* (
  { tables }: { readonly tables: SubscriptionTables },
  tx: JazzTransaction,
  selection: string | SubscriptionWithVersion,
  mappings: ReadMappings,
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
  return (yield* assignedTerms(tx, row, mappings)).terms;
});

export const assignedTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  row: SubscriptionWithVersion,
  mappings: ReadMappings,
) {
  const { billingInterval: interval, billingIntervalCount: intervalCount, planVersion } = row;
  if (!interval || !intervalCount || !planVersion || planVersion.id !== row.planVersionId)
    return yield* new InvalidSubscription({ subscriptionId: row.id });
  const price = yield* resolveAssignedPrice(tx, planVersion, { interval, intervalCount }, mappings);
  if (!price) return yield* new InvalidSubscription({ subscriptionId: row.id });
  const { amountCents, ...terms } = price;
  return { terms: bindTerms(row, terms), amountCents };
});

class InvalidSubscription extends Data.TaggedError("InvalidSubscription")<{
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
