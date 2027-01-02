/* Compare local billing references with the choices on their commercial version. */
import { Array, Data, Effect } from "effect";
import type { JazzError } from "jazz-tools/effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";

import { sameCycle } from "./prices.ts";
import type { BillingChoice } from "./prices.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const checkedMappings = Effect.fnUntraced(function* <M extends PriceMapping>(
  tx: BillingReads,
  planVersionId: string,
  prices: readonly BillingChoice[],
  mappings: ReadMappings<M> | ReadonlyMap<string, readonly M[]>,
) {
  const rows =
    typeof mappings === "function"
      ? yield* mappings(tx, planVersionId)
      : (mappings.get(planVersionId) ?? []);

  for (const row of rows) {
    if (!prices.some((p) => sameCycle(p, row)))
      return yield* new MappingConflict({
        planVersionId,
        field: `billing cycle ${row.interval}/${row.intervalCount}`,
      });
  }

  return rows;
});

export const findPriceMapping = Effect.fnUntraced(function* (
  tx: BillingReads,
  planVersionId: string,
  prices: readonly BillingChoice[],
  choice: BillingChoice,
  read: ReadMappings,
) {
  const rows = yield* checkedMappings(tx, planVersionId, prices, read);
  return Array.findFirst(rows, (row) => sameCycle(row, choice));
});

export type PriceMapping = BillingChoice & { readonly providerPriceId: string };

export type ReferenceFailure = {
  readonly _tag: "PriceReferenceConflict";
  readonly planVersionId: string;
  readonly field: string;
};

export type ReadMappings<M extends PriceMapping = PriceMapping> = (
  tx: BillingReads,
  versionId: string,
) => Effect.Effect<readonly M[], ReferenceFailure | JazzError>;

export class MappingConflict extends Data.TaggedError("MappingConflict")<{
  planVersionId: string;
  field: string;
}> {
  override get message() {
    return `Conflicting ${this.field} on version ${this.planVersionId}`;
  }
}
