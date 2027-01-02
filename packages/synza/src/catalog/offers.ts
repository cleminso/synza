/* Resolve new offers from published declarations and cycle changes from assigned terms. */
import { Array, Data, Effect, Option } from "effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";
import type { app, SynzaPlanVersion, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

import { checkedMappings, findPriceMapping } from "./mappings.ts";
import type { ReadMappings } from "./mappings.ts";
import { isPriceList } from "./prices.ts";
import type { Price, BillingCycle, BillingInterval } from "./prices.ts";
import { findMatchingVersion, matchingVersions } from "./versions.ts";
import type { Catalog, CatalogEntry, CatalogTables } from "./versions.ts";

export function findEntry(catalog: Catalog, planId: string) {
  return catalog.entries.find(({ plan }) => plan.id === planId);
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
export const resolveOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  input: Choice & { readonly planId: string },
  entry: CatalogEntry | undefined,
  mappings: ReadMappings,
) {
  const { planId } = input;
  const { plan, version } = yield* publishedPlan(tx, tables, planId, entry);
  const { prices } = plan;
  if (!prices) return yield* freeOffer(tx, tables, version);

  if (prices[0].interval === "once") {
    yield* requirePrice(tx, mappings, version, prices, prices[0]);
    return yield* new InvalidOfferSelection({ planId });
  }

  const price = chooseCycle(prices, input);
  if (!price) return yield* new InvalidOfferSelection({ planId });

  const providerPriceId = yield* requirePrice(tx, mappings, version, prices, price);
  return yield* recurringOffer(version, price, providerPriceId);
});

// @lat: [[purchase#Buy a Plan]]
export const resolvePurchaseOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  ctx: Defaults & Billing,
  planId: string,
) {
  const entry = findEntry(ctx.catalog, planId);
  const { plan, version } = yield* publishedPlan(tx, ctx.tables, planId, entry);
  const { prices, allowQuantity } = plan;
  if (!prices) return yield* new InvalidOfferSelection({ planId });

  const planVersionId = version.id;
  const refs = yield* checkedMappings(tx, planVersionId, prices, ctx.provider.catalog.mappings);
  if (!refs.length) return yield* new OfferUnavailable({ planId });

  const price = prices[0];
  if (price.interval !== "once") return yield* new InvalidOfferSelection({ planId });

  const inclusions = yield* tx.all(ctx.tables.synza_plan_feature.where({ planVersionId }));

  return {
    planVersionId,
    providerPriceId: refs[0].providerPriceId,
    inclusions,
    allowQuantity: allowQuantity ?? false,
    currency: ctx.catalog.currency,
    unitAmountCents: BigInt(price.amountCents),
  } as const;
});

// @lat: [[subscription#Change the billing cycle]]
export const resolveCycle = Effect.fnUntraced(function* (
  tx: BillingReads,
  assignment: Assigned,
  input: Choice,
  mappings: ReadMappings,
) {
  const version = assignment.planVersion;
  if (!isPriceList(version.prices))
    return yield* new InvalidPlanPrices({ planVersionId: version.id });

  const price = chooseCycle(version.prices, input);
  if (!price) return yield* new CycleConflict({ planVersionId: version.id });

  const providerPriceId = yield* requirePrice(tx, mappings, version, version.prices, price);
  return yield* recurringOffer(version, price, providerPriceId);
});

// @lat: [[catalog#Actions]]
function recurringOffer<V extends Assigned["planVersion"]>(
  version: V,
  price: Extract<Price, BillingCycle>,
  providerPriceId: string,
) {
  const currency = version.priceCurrency;
  if (!currency) return Effect.fail(new InvalidPlanPrices({ planVersionId: version.id }));
  return Effect.succeed({
    kind: "recurring",
    version,
    ...recurringPrice(version.id, currency, price, providerPriceId),
  } as const);
}

function recurringPrice(
  planVersionId: string,
  currency: RecurringPrice["currency"],
  { interval, intervalCount, amountCents: unitAmountCents }: Extract<Price, BillingCycle>,
  providerPriceId: string,
): RecurringPrice {
  return { planVersionId, currency, providerPriceId, interval, intervalCount, unitAmountCents };
}

// @lat: [[catalog#Choose default Plans]]
export function resolveDefault(tx: BillingReads, ctx: Defaults, group: string) {
  const entry = ctx.catalog.entries.find(({ plan }) => plan.default && plan.group === group);
  return selectFreeOffer(tx, ctx.tables, entry);
}

export const resolveDefaults = Effect.fnUntraced(function* (
  tx: BillingReads,
  ctx: Defaults & { tables: Pick<typeof app, "union"> },
) {
  const entries = ctx.catalog.entries.filter((entry) => entry.plan.default && isFreeEntry(entry));
  const versions = yield* matchingVersions(tx, ctx.tables, entries);
  if (!versions.size) return [];
  const rows = yield* tx.all(
    ctx.tables.synza_plan_feature.where({
      planVersionId: { in: [...versions.values()].map((version) => version.id) },
    }),
  );
  const inclusions = Array.groupBy(rows, (row) => row.planVersionId);
  const offers: FreeOffer[] = [];
  for (const { plan } of entries) {
    const planVersion = versions.get(plan.id);
    if (planVersion)
      offers.push({ kind: "free", planVersion, inclusions: inclusions[planVersion.id] ?? [] });
  }
  return offers;
});

export function readPlanVersion(
  tx: BillingReads,
  tables: Pick<Tables, "synza_plan_version">,
  planVersionId: string,
) {
  return tx.one(tables.synza_plan_version.where({ id: planVersionId }));
}

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const publishedPlan = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planId: string,
  entry: CatalogEntry | undefined,
) {
  if (entry?.plan.id !== planId) return yield* new OfferUnavailable({ planId });

  const match = yield* findMatchingVersion(tx, tables, entry);
  if (Option.isNone(match)) return yield* new OfferUnavailable({ planId });

  return { plan: entry.plan, version: match.value };
});

const requirePrice = Effect.fnUntraced(function* (
  tx: BillingReads,
  mappings: ReadMappings,
  { id: planVersionId, planId }: Pick<SynzaPlanVersion, "id" | "planId">,
  prices: readonly Price[],
  price: Price,
) {
  const ref = yield* findPriceMapping(tx, planVersionId, prices, price, mappings);
  if (Option.isNone(ref)) return yield* new OfferUnavailable({ planId });
  return ref.value.providerPriceId;
});

const freeOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planVersion: SynzaPlanVersion,
) {
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: planVersion.id }),
  );
  return { kind: "free", planVersion, inclusions } as const;
});

export const selectFreeOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  entry: CatalogEntry | undefined,
) {
  if (!entry || !isFreeEntry(entry)) return Option.none();

  const version = yield* findMatchingVersion(tx, tables, entry);
  if (Option.isNone(version)) return Option.none();
  return Option.some(yield* freeOffer(tx, tables, version.value));
});

function chooseCycle(prices: readonly Price[], input: Choice) {
  const interval = input.interval ?? (prices.length === 1 ? prices[0].interval : undefined);
  return prices.find(
    (p): p is Extract<Price, BillingCycle> =>
      p.interval !== "once" &&
      p.interval === interval &&
      p.intervalCount === (input.intervalCount ?? 1),
  );
}

function matchesBillingCycle(row: Assigned, cycle: BillingCycle) {
  return row.billingInterval === cycle.interval && row.billingIntervalCount === cycle.intervalCount;
}

export function matchesRequestedCycle(row: Assigned, input: Choice) {
  const { prices } = row.planVersion;
  const choice = isPriceList(prices) ? chooseCycle(prices, input) : undefined;
  return choice !== undefined && matchesBillingCycle(row, choice);
}

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
// The assigned cycle belongs to the retained version, not the current declaration.
export const resolveAssignedPrice = Effect.fnUntraced(function* (
  tx: BillingReads,
  version: Assigned["planVersion"],
  cycle: BillingCycle,
  mappings: ReadMappings,
) {
  const { id: planVersionId, prices, priceCurrency: currency } = version;
  if (!currency || !isPriceList(prices)) return;
  const ref = yield* findPriceMapping(tx, planVersionId, prices, cycle, mappings);
  if (Option.isNone(ref)) return;
  const price = chooseCycle(prices, cycle);
  if (!price) return;
  return recurringPrice(planVersionId, currency, price, ref.value.providerPriceId);
});

export function isFreeEntry(entry: CatalogEntry) {
  return !entry.plan.prices;
}

export function isFreeVersion(version: Pick<SynzaPlanVersion, "prices" | "priceCurrency">) {
  return version.prices === null && version.priceCurrency === null;
}

export type PurchaseOffer = Effect.Success<ReturnType<typeof resolvePurchaseOffer>>;
export interface RecurringPrice extends BillingCycle {
  readonly planVersionId: string;
  readonly currency: NonNullable<SynzaPlanVersion["priceCurrency"]>;
  readonly providerPriceId: string;
  readonly unitAmountCents: Price["amountCents"];
}
export type FreeOffer = Effect.Success<ReturnType<typeof freeOffer>>;

type Tables = Pick<CatalogTables, "synza_plan_version" | "synza_plan_feature">;
type Defaults = { readonly tables: Tables; readonly catalog: Catalog };
type Billing = { readonly provider: { readonly catalog: { readonly mappings: ReadMappings } } };
type Choice = {
  readonly interval?: BillingInterval | undefined;
  readonly intervalCount?: number | undefined;
};
type Assigned = Pick<SynzaSubscription, "billingInterval" | "billingIntervalCount"> & {
  readonly planVersion: Pick<
    SynzaPlanVersion,
    "id" | "planId" | "prices" | "priceCurrency" | "groupId"
  >;
};

export class OfferUnavailable extends Data.TaggedError("OfferUnavailable")<{ planId: string }> {}

export class InvalidOfferSelection extends Data.TaggedError("InvalidOfferSelection")<{
  planId: string;
}> {}

class InvalidPlanPrices extends Data.TaggedError("InvalidPlanPrices")<{ planVersionId: string }> {}

class CycleConflict extends Data.TaggedError("CycleConflict")<{ planVersionId: string }> {}
