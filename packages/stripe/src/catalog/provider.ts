/* Accept Stripe mappings without replacing an established Product or Price. */
import { Effect, Result } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { Price, PriceMapping } from "synza/provider";
import type { CatalogProvider, PublicationTarget, PublicationError } from "synza/provider";
import {
  InvalidCatalog,
  MappingConflict,
  billingTransaction,
  isPriceList,
  missingChoices,
} from "synza/provider";
import type { BillingChoice, BillingReads } from "synza/provider";

import type { app, SynzaStripePlan } from "#jazz/bindings/jazz.generated.ts";

import { createPrice, createProduct, syncProductName } from "./requests.ts";

export function catalogProvider(tables: CatalogTables, client: Stripe): CatalogProvider {
  return {
    publish: (db, target) => publish(db, tables, client, target),
    mappings: (tx, id) => readMappings(tx, tables, id),
  };
}

// @lat: [[stripe#Catalog publication]]
export function validatePrice(planId: string, price: Price) {
  if (price.interval === "once") return;
  const max = price.interval === "month" ? 36 : 3;
  if (price.intervalCount > max)
    throw new InvalidCatalog({
      message: `Plan "${planId}": use an intervalCount from 1 to ${max} for ${price.interval} with Stripe.`,
    });
}

// @lat: [[stripe#Catalog publication#Interrupted push]]
const publish = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CatalogTables,
  client: Stripe,
  target: PublicationTarget,
) {
  const { missing, productId, rename } = yield* billingTransaction(db, (tx) =>
    prepare(tx, tables, target),
  );
  const id = productId ?? (yield* createProduct(client, target.name));
  const display = rename
    ? yield* syncProductName(client, id, target.name)
    : productId
      ? {}
      : { display: "synced" as const };
  const failures: { price: Price; error: PublicationError }[] = [];
  let established = productId !== undefined;
  for (const price of missing) {
    const result = yield* Effect.result(
      Effect.gen(function* () {
        const priceId = yield* createPrice(client, id, target.currency, price);
        yield* billingTransaction(db, (tx) =>
          recordPrice(tx, tables, target, { productId: id, priceId, price }, established),
        );
      }),
    );
    if (Result.isFailure(result)) failures.push({ price, error: result.failure });
    else established = true;
  }
  return { ...display, failures };
});

// @lat: [[stripe#Catalog publication]]
const prepare = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  target: PublicationTarget,
) {
  const { planVersionId, prices, currency } = target;
  const current = yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));
  const choices = yield* Effect.fromResult(billingChoices(planVersionId, current));
  const missing = yield* Effect.fromResult(missingChoices(planVersionId, prices, choices));
  if (!missing.length)
    return { missing, productId: current[0].stripeProductId, rename: target.nameChanged };
  const { versions, mappings } = yield* planResources(tx, tables, target);
  const productId = mappings[0]?.stripeProductId;
  const create: Price[] = [];
  for (const price of missing) {
    const compatible = mappings.find((row) => {
      if (!matches(row, price) || !row.stripePriceId.trim()) return false;
      const source = versions.get(row.planVersionId);
      return (
        source?.priceCurrency === currency &&
        isPriceList(source.prices) &&
        source.prices.some((p) => matches(row, p) && p.amountCents === price.amountCents)
      );
    });
    if (compatible)
      yield* insertMapping(
        tx,
        tables,
        planVersionId,
        price,
        compatible.stripeProductId,
        compatible.stripePriceId,
      );
    else create.push(price);
  }
  const source = mappings[0];
  const rename =
    source !== undefined &&
    (target.nameChanged ||
      (!current.length &&
        (versions.get(source.planVersionId)?.name ?? target.planId) !== target.name));
  return { missing: create, productId, rename };
});

const planResources = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  { planId, planVersionId }: PublicationTarget,
) {
  const versions = yield* tx.all(tables.synza_plan_version.where({ planId }));
  if (!versions.some((version) => version.id === planVersionId))
    return yield* new MappingConflict({ planVersionId, field: "planId" });
  const mappings = yield* tx.all(
    tables.synza_stripe_plan.where({
      planVersionId: { in: versions.map((version) => version.id) },
    }),
  );
  if (hasProductConflict(mappings))
    return yield* new MappingConflict({ planVersionId, field: "stripeProductId" });
  return { versions: new Map(versions.map((v) => [v.id, v])), mappings };
});

// @lat: [[catalogPublication#Continuation and concurrency]]
const recordPrice = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  target: PublicationTarget,
  mapping: { readonly productId: string; readonly priceId: string; readonly price: Price },
  established: boolean,
) {
  const { planVersionId } = target;
  const { productId, priceId: stripePriceId, price } = mapping;
  // Only a first mapping can race to establish a different Product across versions.
  const rows = established
    ? yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }))
    : (yield* planResources(tx, tables, target)).mappings;
  if (rows.some((row) => row.stripeProductId !== productId))
    return yield* new MappingConflict({ planVersionId, field: "stripeProductId" });
  const existing = rows.find((row) => row.planVersionId === planVersionId && matches(row, price));
  if (existing) {
    if (existing.stripePriceId === stripePriceId) return;
    return yield* new MappingConflict({ planVersionId, field: "stripePriceId" });
  }
  yield* insertMapping(tx, tables, planVersionId, price, productId, stripePriceId);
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
export const readMappings = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: Tables,
  planVersionId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));
  return yield* Effect.fromResult(billingChoices(planVersionId, rows));
});

function hasProductConflict(rows: readonly SynzaStripePlan[]) {
  return rows.some(
    (row) => !row.stripeProductId.trim() || row.stripeProductId !== rows[0].stripeProductId,
  );
}

function billingChoices(
  planVersionId: string,
  rows: readonly SynzaStripePlan[],
): Result.Result<PriceMapping[], MappingConflict> {
  const conflict = (field: string) => Result.fail(new MappingConflict({ planVersionId, field }));
  if (hasProductConflict(rows)) return conflict("stripeProductId");
  const choices: PriceMapping[] = [];
  for (const row of rows) {
    const { billingInterval: interval, billingIntervalCount: count } = row;
    if (!row.stripePriceId.trim()) return conflict("stripePriceId");
    if (choices.some((choice) => matches(row, choice))) return conflict("duplicate billing cycle");
    const priceId = row.stripePriceId;
    if (interval === "once" && count === null) choices.push({ interval, priceId });
    else if (interval !== "once" && count !== null && count > 0)
      choices.push({ interval, intervalCount: count, priceId });
    else return conflict("billingIntervalCount");
  }
  return Result.succeed(choices);
}

function matches(row: SynzaStripePlan, choice: BillingChoice) {
  return (
    row.billingInterval === choice.interval &&
    row.billingIntervalCount === (choice.intervalCount ?? null)
  );
}

type Tables = Pick<typeof app, "synza_stripe_plan">;

type CatalogTables = Tables & Pick<typeof app, "synza_plan_version">;
