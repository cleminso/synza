/* Select retained offers that match the host's terms and accepted mappings. */
import { Data, Effect, Option, Result } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "#api/error.ts";
import type { BillingReads } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanFeature,
  SynzaPlanVersion,
  SynzaSubscription,
} from "#jazz/bindings/jazz.generated.ts";

import { findPriceMapping } from "./mappings.ts";
import type { ReadPriceMappings, MappingConflict } from "./mappings.ts";
import { isPriceList } from "./prices.ts";
import type { Price } from "./prices.ts";
import { declaredPlan, findMatchingVersion } from "./versions.ts";
import type { Catalog, CatalogEntry } from "./versions.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const selectPurchaseOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  { tables, catalog, provider }: PaidResources & { readonly catalog: Catalog },
  planId: string,
): Effect.fn.Return<Option.Option<PurchaseOffer>, JazzError | MappingConflict | NotOneTimePlan> {
  const entry = declaredPlan(catalog, planId);
  if (!entry) return Option.none();

  const { prices, allowQuantity } = entry.plan;
  // Purchase selects no cycle. Only a ready, unambiguous offer can be the wrong kind.
  if (prices && prices.length !== 1) return Option.none();

  const version = yield* findMatchingVersion(tx, tables, entry);
  if (Option.isNone(version)) return Option.none();
  if (!prices) return yield* new NotOneTimePlan({ planId });

  const planVersionId = version.value.id;
  const [price] = prices;
  const { mappings } = provider.catalog;
  const mapping = yield* findPriceMapping(tx, planVersionId, prices, price, mappings);
  if (Option.isNone(mapping)) return Option.none();
  if (price.interval !== "once") return yield* new NotOneTimePlan({ planId });

  const inclusions = yield* tx.all(tables.synza_plan_feature.where({ planVersionId }));
  return Option.some({
    planVersionId,
    priceId: mapping.value.priceId,
    amountCents: BigInt(price.amountCents),
    currency: catalog.currency,
    allowQuantity: allowQuantity ?? false,
    inclusions,
  });
});

type SubscriptionVersion = Pick<
  SynzaPlanVersion,
  "id" | "planId" | "groupId" | "priceCurrency" | "prices"
>;

// A missing price list identifies a Free candidate. Activation also requires no currency.
export function isUnpriced(version: Pick<SynzaPlanVersion, "prices">) {
  return version.prices === null;
}

export function isFreeVersion(version: Pick<SynzaPlanVersion, "prices" | "priceCurrency">) {
  return isUnpriced(version) && version.priceCurrency === null;
}

type AssignedCycle = Pick<SynzaSubscription, "billingInterval" | "billingIntervalCount"> & {
  readonly planVersion: SubscriptionVersion;
};

type CycleInput = {
  readonly interval?: "month" | "year" | undefined;
  readonly intervalCount?: number | undefined;
};

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
export function matchesBillingCycle(row: AssignedCycle, input: CycleInput) {
  if (row.billingIntervalCount !== (input.intervalCount ?? 1)) return false;
  if (input.interval) return row.billingInterval === input.interval;
  const { prices } = row.planVersion;
  return isPriceList(prices) && prices.length === 1;
}

// @lat: [[subscription#Change a Plan#Change timing]]
export function recurringPrice(row: AssignedCycle) {
  const { prices } = row.planVersion;
  if (!isPriceList(prices)) return;
  return prices.find((price) => price.interval !== "once" && matchesBillingCycle(row, price));
}

interface SubscriptionChoice {
  readonly target: CatalogEntry | SubscriptionVersion;
  readonly prices: readonly Price[];
  readonly cycle: Exclude<Price, { interval: "once" }>;
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
export function selectBillingCycle(
  target: SubscriptionChoice["target"] | undefined,
  input: CycleInput,
): Result.Result<SubscriptionChoice | undefined, SynzaError> {
  if (!target) return Result.succeed(undefined);

  const assigned = "id" in target;
  const retained = assigned ? target.prices : null;
  if (retained != null && !isPriceList(retained))
    return Result.fail(new SynzaError("INTERNAL_ERROR"));

  const prices = assigned ? retained : target.plan.prices;
  if (!prices) return Result.succeed(undefined);

  const interval = input.interval ?? (prices.length === 1 ? prices[0].interval : undefined);
  const intervalCount = input.intervalCount ?? 1;
  const cycle =
    interval &&
    prices.find((price) => price.interval === interval && price.intervalCount === intervalCount);
  if (!cycle || cycle.interval === "once")
    return Result.fail(new SynzaError(assigned ? "CONFLICT" : "INVALID_INPUT"));

  return Result.succeed({ target, prices, cycle });
}

// @lat: [[subscription#Change the billing cycle]]
export const selectSubscriptionOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  { tables, provider }: PaidResources,
  { target, prices, cycle }: SubscriptionChoice,
) {
  const version = yield* subscriptionVersion(tx, tables, target);
  const mapping = yield* findPriceMapping(tx, version.id, prices, cycle, provider.catalog.mappings);
  if (Option.isNone(mapping)) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  return { ...cycle, version, priceId: mapping.value.priceId };
});

// A cycle switch or scheduled Free target keeps its captured version, even after omission.
export const subscriptionVersion = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CatalogTables,
  target: CatalogEntry | SubscriptionVersion,
) {
  if ("id" in target) return target;
  const version = yield* findMatchingVersion(tx, tables, target);
  if (Option.isNone(version)) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  return version.value;
});

// @lat: [[catalog#Choose default Plans]]
export const selectFreeDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  { entries }: Catalog,
  explicit?: FreeOffer,
) {
  const offers: FreeOffer[] = explicit ? [explicit] : [];
  for (const entry of entries) {
    if (!entry.plan.default || entry.plan.group === explicit?.planVersion.groupId) continue;
    const offer = yield* selectFreeOffer(tx, tables, entry);
    if (Option.isSome(offer)) offers.push(offer.value);
  }
  return offers;
});

export const selectFreeOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CatalogTables,
  entry: CatalogEntry | undefined,
): Effect.fn.Return<Option.Option<FreeOffer>, JazzError> {
  if (!entry || entry.plan.prices) return Option.none();
  const version = yield* findMatchingVersion(tx, tables, entry);
  if (Option.isNone(version)) return Option.none();
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: version.value.id }),
  );
  return Option.some({ planVersion: version.value, inclusions });
});

type CatalogTables = Pick<typeof app, "synza_plan_version" | "synza_plan_feature">;
interface PaidResources {
  readonly tables: CatalogTables;
  readonly provider: { readonly catalog: { readonly mappings: ReadPriceMappings } };
}

export interface FreeOffer {
  readonly planVersion: SynzaPlanVersion;
  readonly inclusions: readonly SynzaPlanFeature[];
}

class NotOneTimePlan extends Data.TaggedError("NotOneTimePlan")<{ planId: string }> {}

export interface PurchaseOffer {
  readonly currency: Catalog["currency"];
  readonly allowQuantity: boolean;
  readonly planVersionId: string;
  readonly priceId: string;
  readonly amountCents: bigint;
  readonly inclusions: readonly SynzaPlanFeature[];
}
