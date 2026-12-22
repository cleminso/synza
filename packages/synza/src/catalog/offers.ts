/* Resolve new offers from published declarations and cycle changes from assigned terms. */
import { Data, Effect, Option } from "effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";
import type { SynzaPlanVersion, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

import { checkedMappings, findPriceMapping } from "./mappings.ts";
import type { ReadMappings } from "./mappings.ts";
import { isPriceList } from "./prices.ts";
import type { Price, BillingCycle } from "./prices.ts";
import { findMatchingVersion } from "./versions.ts";
import type { Catalog, CatalogEntry, CatalogTables } from "./versions.ts";

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
export const resolveOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  ctx: Defaults & Billing,
  input: Choice & { readonly planId: string },
) {
  const { planId } = input;
  const { plan, version } = yield* publishedPlan(tx, ctx, planId);
  const { prices } = plan;
  if (!prices) return yield* freeOffer(tx, ctx.tables, version);

  if (prices[0].interval === "once") {
    yield* requirePrice(tx, ctx, version, prices, prices[0]);
    return yield* new InvalidOfferSelection({ planId });
  }

  const price = chooseCycle(prices, input);
  if (!price) return yield* new InvalidOfferSelection({ planId });

  const priceId = yield* requirePrice(tx, ctx, version, prices, price);
  return { kind: "recurring", version, priceId, ...price } as const;
});

// @lat: [[purchase#Buy a Plan]]
export const resolvePurchaseOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  ctx: Defaults & Billing,
  planId: string,
) {
  const { plan, version } = yield* publishedPlan(tx, ctx, planId);
  const { prices, allowQuantity } = plan;
  if (!prices) return yield* new InvalidOfferSelection({ planId });

  const planVersionId = version.id;
  const refs = yield* checkedMappings(tx, planVersionId, prices, ctx.provider.catalog.mappings);
  if (!refs.length) return yield* new OfferUnavailable({ planId });

  const price = prices[0];
  if (price.interval !== "once") return yield* new InvalidOfferSelection({ planId });

  const inclusions = yield* tx.all(ctx.tables.synza_plan_feature.where({ planVersionId }));

  return {
    kind: "oneTime",
    planVersionId,
    priceId: refs[0].priceId,
    inclusions,
    allowQuantity: allowQuantity ?? false,
    currency: ctx.catalog.currency,
    amountCents: BigInt(price.amountCents),
  } as const;
});

// @lat: [[subscription#Change the billing cycle]]
export const resolveCycle = Effect.fnUntraced(function* <A extends Assigned>(
  tx: BillingReads,
  ctx: Billing,
  assignment: Assigned,
  input: Choice,
  captured?: A,
) {
  const version = assignment.planVersion;
  if (!isPriceList(version.prices))
    return yield* new InvalidPlanPrices({ planVersionId: version.id });

  const price = chooseCycle(version.prices, input);
  if (!price) return yield* new CycleConflict({ planVersionId: version.id });

  if (matchesBillingCycle(assignment, price)) return { kind: "unchanged" } as const;
  if (captured && matchesTerms(captured, version.id, price))
    return { kind: "captured", selection: captured } as const;

  const priceId = yield* requirePrice(tx, ctx, version, version.prices, price);
  return { kind: "recurring", version, priceId, ...price } as const;
});

// @lat: [[catalog#Choose default Plans]]
export function resolveDefault(tx: BillingReads, ctx: Defaults, group: string) {
  const entry = ctx.catalog.entries.find(({ plan }) => plan.default && plan.group === group);
  return selectFreeOffer(tx, ctx.tables, entry);
}

export const resolveDefaults = Effect.fnUntraced(function* (tx: BillingReads, ctx: Defaults) {
  const offers: FreeOffer[] = [];
  for (const entry of ctx.catalog.entries) {
    if (!entry.plan.default) continue;
    const offer = yield* selectFreeOffer(tx, ctx.tables, entry);
    if (Option.isSome(offer)) offers.push(offer.value);
  }
  return offers;
});

export function getTerms(
  tx: BillingReads,
  tables: Pick<Tables, "synza_plan_version">,
  planVersionId: string,
) {
  return tx.one(tables.synza_plan_version.where({ id: planVersionId }));
}

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
const publishedPlan = Effect.fnUntraced(function* (
  tx: BillingReads,
  ctx: Defaults,
  planId: string,
) {
  const entry = ctx.catalog.entries.find((e) => e.plan.id === planId);
  if (!entry) return yield* new OfferUnavailable({ planId });

  const match = yield* findMatchingVersion(tx, ctx.tables, entry);
  if (Option.isNone(match)) return yield* new OfferUnavailable({ planId });

  return { plan: entry.plan, version: match.value };
});

const requirePrice = Effect.fnUntraced(function* (
  tx: BillingReads,
  ctx: Billing,
  { id: planVersionId, planId }: Pick<SynzaPlanVersion, "id" | "planId">,
  prices: readonly Price[],
  price: Price,
) {
  const ref = yield* findPriceMapping(
    tx,
    planVersionId,
    prices,
    price,
    ctx.provider.catalog.mappings,
  );
  if (Option.isNone(ref)) return yield* new OfferUnavailable({ planId });
  return ref.value.priceId;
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
  if (!entry || entry.plan.prices) return Option.none();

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

export function matchesSelection(row: Assigned, input: Choice) {
  const { prices } = row.planVersion;
  const choice = isPriceList(prices) ? chooseCycle(prices, input) : undefined;
  return choice !== undefined && matchesBillingCycle(row, choice);
}

export function matchesTerms(row: Assigned, planVersionId: string, cycle: BillingCycle) {
  return row.planVersion.id === planVersionId && matchesBillingCycle(row, cycle);
}

// @lat: [[subscription#Change a Plan#Change timing]]
export function comparePrices(
  row: Assigned,
  target: BillingCycle & { readonly amountCents: string },
) {
  const { prices } = row.planVersion;
  if (!isPriceList(prices)) return;

  const source = prices.find((p) => p.interval !== "once" && matchesBillingCycle(row, p));
  if (!source) return;

  return {
    sameCycle: matchesBillingCycle(row, target),
    higherAmount: BigInt(target.amountCents) > BigInt(source.amountCents),
  };
}

export function isUnpriced(version: Pick<SynzaPlanVersion, "prices">) {
  return version.prices === null;
}

export function isFreeVersion(version: Pick<SynzaPlanVersion, "prices" | "priceCurrency">) {
  return isUnpriced(version) && version.priceCurrency === null;
}

export type PurchaseOffer = Effect.Success<ReturnType<typeof resolvePurchaseOffer>>;
export type FreeOffer = Effect.Success<ReturnType<typeof freeOffer>>;

type Tables = Pick<CatalogTables, "synza_plan_version" | "synza_plan_feature">;
type Defaults = { readonly tables: Tables; readonly catalog: Catalog };
type Billing = { readonly provider: { readonly catalog: { readonly mappings: ReadMappings } } };
type Choice = {
  readonly interval?: BillingCycle["interval"] | undefined;
  readonly intervalCount?: number | undefined;
};
type Assigned = Pick<SynzaSubscription, "billingInterval" | "billingIntervalCount"> & {
  readonly planVersion: Pick<
    SynzaPlanVersion,
    "id" | "planId" | "prices" | "priceCurrency" | "groupId"
  >;
};

class OfferUnavailable extends Data.TaggedError("OfferUnavailable")<{ planId: string }> {}

class InvalidOfferSelection extends Data.TaggedError("InvalidOfferSelection")<{ planId: string }> {}

class InvalidPlanPrices extends Data.TaggedError("InvalidPlanPrices")<{ planVersionId: string }> {}

class CycleConflict extends Data.TaggedError("CycleConflict")<{ planVersionId: string }> {}
