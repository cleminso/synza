/* Preserve the accepted Stripe Product and Price for each version and billing choice. */
import { Array, Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { BillingReads, PriceMapping } from "synza/provider";

import type { app, SynzaStripePlan } from "#jazz/bindings/jazz.generated.ts";

export const readPriceMappings = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planVersionId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));
  return yield* validateMappings(planVersionId, rows);
});

export const previewMappings = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planVersionIds: string[],
) {
  const rows = yield* tx.all(
    tables.synza_stripe_plan.where({ planVersionId: { in: planVersionIds } }),
  );
  const byVersion = Array.groupBy(rows, (row) => row.planVersionId);
  const mappings = new Map<string, readonly PriceMapping[]>();
  for (const id of planVersionIds) {
    mappings.set(id, yield* validateMappings(id, byVersion[id] ?? []));
  }
  return mappings;
});

const validateMappings = Effect.fnUntraced(function* (
  planVersionId: string,
  rows: SynzaStripePlan[],
) {
  const mappings: Array<PriceMapping & { productId: string }> = [];
  const conflict = (field: string) => new PriceReferenceConflict({ planVersionId, field });

  for (const row of rows) {
    const {
      billingInterval: interval,
      billingIntervalCount: count,
      stripeProductId: productId,
      stripePriceId,
    } = row;

    if (!productId.trim() || productId !== rows[0].stripeProductId)
      return yield* conflict("stripeProductId");
    if (!stripePriceId.trim()) return yield* conflict("stripePriceId");
    if (storedReference(mappings, interval, count))
      return yield* conflict("duplicate billing cycle");

    if (interval === "once") {
      if (count !== null) return yield* conflict("billingIntervalCount");
      mappings.push({ productId, providerPriceId: stripePriceId, interval });
    } else {
      if (!count || count < 1) return yield* conflict("billingIntervalCount");
      mappings.push({ productId, providerPriceId: stripePriceId, interval, intervalCount: count });
    }
  }

  return mappings;
});

// @lat: [[catalogPublication#Continuation and concurrency]]
export const acceptMapping = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  planVersionId: string,
  productId: string,
  mapping: PriceMapping,
) {
  const current = yield* readPriceMappings(tx, tables, planVersionId);
  if (current.length && current[0].productId !== productId)
    return yield* new PriceReferenceConflict({ planVersionId, field: "stripeProductId" });

  const existing = storedReference(current, mapping.interval, mapping.intervalCount ?? null);
  if (existing) {
    if (existing.providerPriceId !== mapping.providerPriceId)
      return yield* new PriceReferenceConflict({ planVersionId, field: "stripePriceId" });
    return;
  }

  yield* tx.insert(tables.synza_stripe_plan, {
    planVersionId,
    stripeProductId: productId,
    stripePriceId: mapping.providerPriceId,
    billingInterval: mapping.interval,
    billingIntervalCount: mapping.intervalCount ?? null,
  });
});

// Stripe stores one reference per version and interval key. One-time rows use a null count.
function storedReference(
  rows: readonly PriceMapping[],
  interval: PriceMapping["interval"],
  count: number | null,
) {
  return rows.find((row) => row.interval === interval && (row.intervalCount ?? null) === count);
}

type Tables = Pick<typeof app, "synza_stripe_plan">;

class PriceReferenceConflict extends Data.TaggedError("PriceReferenceConflict")<{
  planVersionId: string;
  field: string;
}> {
  override get message() {
    return `Stripe Price reference conflict on version ${this.planVersionId}: ${this.field}`;
  }
}
