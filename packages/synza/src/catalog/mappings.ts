/* Match accepted provider references to the billing choices of one version. */
import { Data, Effect, Array } from "effect";
import type { JazzError } from "jazz-tools/effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";

import { sameIntervalAndCount } from "./prices.ts";
import type { BillingChoice } from "./prices.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const findPriceMapping = Effect.fnUntraced(function* (
  tx: BillingReads,
  versionId: string,
  prices: readonly BillingChoice[],
  requested: BillingChoice,
  mappings: ReadPriceMappings,
) {
  const accepted = yield* mappings(tx, versionId);
  const conflict = findMappingConflict(versionId, prices, accepted);
  if (conflict) return yield* conflict;
  return Array.findFirst(accepted, (row) => sameIntervalAndCount(row, requested));
});

export function findMappingConflict(
  planVersionId: string,
  choices: readonly BillingChoice[],
  accepted: readonly BillingChoice[],
) {
  for (const cycle of accepted) {
    if (!choices.some((choice) => sameIntervalAndCount(choice, cycle)))
      return new MappingConflict({
        planVersionId,
        field: `billing cycle ${cycle.interval === "once" ? "once" : `${cycle.interval}/${cycle.intervalCount}`}`,
      });
  }
}

export class MappingConflict extends Data.TaggedError("MappingConflict")<{
  planVersionId: string;
  field: string;
}> {
  override get message() {
    return `Plan version "${this.planVersionId}": conflicting ${this.field}. Verify the accepted mapping against the retained billing choices before retrying.`;
  }
}

export type PriceMapping = BillingChoice & { readonly priceId: string };
export type ReadPriceMappings = (
  tx: BillingReads,
  planVersionId: string,
) => Effect.Effect<readonly PriceMapping[], JazzError | MappingConflict>;
