/* Reuse and accept Stripe mappings without replacing an established Product or Price. */
import { Effect, Function, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { MappingConflict, isPriceList, publicationChoices } from "synza/provider";
import type {
  Price,
  PaidOffer,
  ChoiceResult,
  PriceMapping,
  BillingChoice,
  BillingReads,
} from "synza/provider";

import type { app, SynzaStripePlan } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";

export class ProductConflict extends MappingConflict {
  constructor(planVersionId: string) {
    super({ planVersionId, field: "stripeProductId" });
  }
}

// @lat: [[stripe#Catalog publication]]
export const reusePrices = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  { tables, catalog }: Pick<StripeContext, "tables" | "catalog">,
  { planId, planVersionId, prices, name, nameChanged }: PaidOffer,
) {
  const { choices, productId } = yield* readVersionResources(tx, tables, planVersionId, prices);
  const current = { choices, productId, rename: nameChanged };
  if (choices.every((c) => c.ready)) return current;

  const history = yield* tx.all(
    tables.synza_plan_version.where({ planId }).select("id", "name", "priceCurrency", "prices"),
  );
  const versions = new Map<string, (typeof history)[number]>();
  for (const version of history) versions.set(version.id, version);
  if (!versions.delete(planVersionId))
    return yield* new MappingConflict({ planVersionId, field: "planId" });
  if (!versions.size) return current;

  const mappings = yield* tx.all(
    tables.synza_stripe_plan.where({ planVersionId: { in: [...versions.keys()] } }),
  );
  const source = mappings[0];
  if (!source) return current;
  if (hasProductConflict(mappings) || (productId && source.stripeProductId !== productId))
    return yield* new ProductConflict(planVersionId);

  const pricesOf = Function.memoize((version: (typeof history)[number]) =>
    isPriceList(version.prices) ? version.prices : [],
  );
  function isCompatible(row: SynzaStripePlan, price: Price) {
    if (!matchesIntervalAndCount(row, price) || !row.stripePriceId.trim()) return false;
    const version = versions.get(row.planVersionId);
    if (!version || version.priceCurrency !== catalog.currency) return false;
    return pricesOf(version).some(
      (p) => matchesIntervalAndCount(row, p) && p.amountCents === price.amountCents,
    );
  }

  for (const [index, price] of choices.entries()) {
    if (price.ready) continue;
    const compatible = mappings.find((row) => isCompatible(row, price));
    if (!compatible) continue;

    yield* insertMapping(
      tx,
      tables,
      planVersionId,
      price,
      compatible.stripeProductId,
      compatible.stripePriceId,
    );
    choices[index] = { ...price, ready: true };
  }

  const sourceName = versions.get(source.planVersionId)?.name ?? planId;
  const rename = nameChanged || (!productId && sourceName !== name);
  return { choices, productId: source.stripeProductId, rename };
});

export const readVersionResources = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planVersionId: string,
  prices: readonly (Price | ChoiceResult)[],
) {
  const rows = yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));
  const accepted = yield* Effect.fromResult(decodePriceMappings(planVersionId, rows));
  const choices = yield* publicationChoices(planVersionId, prices, accepted);
  return { choices, productId: rows.at(0)?.stripeProductId };
});

// @lat: [[catalogPublication#Continuation and concurrency]]
export const acceptPriceMapping = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  offer: PaidOffer,
  mapping: { readonly productId: string; readonly priceId: string; readonly price: Price },
  established: boolean,
) {
  const { planVersionId } = offer;
  const { productId, priceId, price } = mapping;
  const rows = yield* readCompetingMappings(tx, tables, offer, established);
  if (rows.some((row) => row.stripeProductId !== productId))
    return yield* new ProductConflict(planVersionId);

  const existing = rows.find(
    (row) => row.planVersionId === planVersionId && matchesIntervalAndCount(row, price),
  );
  if (existing?.stripePriceId === priceId) return;
  if (existing) return yield* new MappingConflict({ planVersionId, field: "stripePriceId" });

  yield* insertMapping(tx, tables, planVersionId, price, productId, priceId);
});

// Only a first mapping can race to establish a different Product across versions.
const readCompetingMappings = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  { planId, planVersionId }: PaidOffer,
  established: boolean,
) {
  if (established) return yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));

  const versions = yield* tx.all(tables.synza_plan_version.where({ planId }).select("id"));
  const ids = versions.map((version) => version.id);
  if (!ids.includes(planVersionId))
    return yield* new MappingConflict({ planVersionId, field: "planId" });

  return yield* tx.all(tables.synza_stripe_plan.where({ planVersionId: { in: ids } }));
});

function insertMapping(
  tx: JazzTransaction,
  tables: Tables,
  planVersionId: string,
  price: Price,
  productId: string,
  stripePriceId: string,
) {
  return tx.insert(tables.synza_stripe_plan, {
    planVersionId,
    stripeProductId: productId,
    stripePriceId,
    billingInterval: price.interval,
    billingIntervalCount: price.intervalCount ?? null,
  });
}

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const readPriceMappings = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planVersionId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));
  return yield* Effect.fromResult(decodePriceMappings(planVersionId, rows));
});

function hasProductConflict(rows: readonly SynzaStripePlan[]) {
  return rows.some(
    (row) => !row.stripeProductId.trim() || row.stripeProductId !== rows[0].stripeProductId,
  );
}

function decodePriceMappings(
  planVersionId: string,
  rows: readonly SynzaStripePlan[],
): Result.Result<PriceMapping[], MappingConflict> {
  const conflict = (field: string) => Result.fail(new MappingConflict({ planVersionId, field }));
  if (hasProductConflict(rows)) return Result.fail(new ProductConflict(planVersionId));

  const choices: PriceMapping[] = [];
  for (const row of rows) {
    const { billingInterval: interval, billingIntervalCount: count, stripePriceId: priceId } = row;
    if (!priceId.trim()) return conflict("stripePriceId");
    if (choices.some((choice) => matchesIntervalAndCount(row, choice)))
      return conflict("duplicate billing cycle");

    if (interval === "once") {
      if (count !== null) return conflict("billingIntervalCount");
      choices.push({ interval, priceId });
      continue;
    }

    if (count === null || !(count > 0)) return conflict("billingIntervalCount");
    choices.push({ interval, intervalCount: count, priceId });
  }
  return Result.succeed(choices);
}

function matchesIntervalAndCount(row: SynzaStripePlan, choice: BillingChoice) {
  return (
    row.billingInterval === choice.interval &&
    row.billingIntervalCount === (choice.intervalCount ?? null)
  );
}

type Tables = Pick<typeof app, "synza_stripe_plan">;

type CatalogTables = Tables & Pick<typeof app, "synza_plan_version">;
