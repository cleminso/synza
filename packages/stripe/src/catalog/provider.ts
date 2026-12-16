/* Accept Stripe mappings without replacing an established Product or Price. */
import { Array, Effect, Option, Result } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingTransaction } from "synza/provider";
import type { Price } from "synza/provider";
import type { CatalogProvider, OnReady, PublicationTarget } from "synza/provider";
import { MappingConflict } from "synza/provider";
import type { BillingChoice } from "synza/provider";

import type { app, SynzaStripePlan } from "#jazz/bindings/jazz.generated.ts";

import { createPrice, createProduct, syncProductName } from "./requests.ts";

export function catalogProvider(tables: CatalogTables, client: Stripe): CatalogProvider {
  return {
    synchronize: synchronize.bind(null, tables, client),
    mappings: (tx: JazzTransaction, id: string) => readMappings(tx, tables, id),
  };
}

// @lat: [[stripe#Catalog publication#Interrupted push]]
const synchronize = Effect.fnUntraced(
  function* (
    tables: CatalogTables,
    client: Stripe,
    db: JazzDb,
    target: PublicationTarget,
    onReady: OnReady,
  ) {
    const { productId: establishedId, missing } = yield* billingTransaction(db, (tx) =>
      productState(tx, tables, target),
    );
    const { productId, ...display } = yield* syncProduct(client, establishedId, target.name);
    const publish = Effect.gen(function* () {
      for (const price of missing) {
        const stripePriceId = yield* createPrice(client, productId, target.currency, price);
        yield* billingTransaction(db, (tx) =>
          acceptMapping(tx, tables, target, { productId, stripePriceId, price }, onReady),
        );
      }
    });
    return yield* Effect.match(publish, {
      onSuccess: () => display,
      onFailure: (error) => ({ ...display, error }),
    });
  },
  Effect.orElseSucceed((error) => ({ error })),
);

// @lat: [[catalogPublication#Continuation and concurrency]]
const productState = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  { planId, planVersionId, missingPrices }: PublicationTarget,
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
  const productId = Option.map(Array.head(mappings), (row) => row.stripeProductId);
  const rows = mappings.filter((row) => row.planVersionId === planVersionId);
  const missing = yield* Effect.fromResult(Result.flatMap(billingChoices(rows), missingPrices));
  return { productId, rows, missing };
});

// @lat: [[stripe#Display metadata]]
const syncProduct = Effect.fnUntraced(function* (
  client: Stripe,
  establishedId: Option.Option<string>,
  name: string,
) {
  if (Option.isSome(establishedId)) {
    const productId = establishedId.value;
    const display = yield* syncProductName(client, productId, name);
    return { productId, ...display };
  }
  const productId = yield* createProduct(client, name);
  return { productId, display: "synced" } as const;
});

// @lat: [[catalogPublication#Acceptance boundaries]]
const acceptMapping = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  target: PublicationTarget,
  mapping: { readonly productId: string; readonly stripePriceId: string; readonly price: Price },
  onReady: OnReady,
) {
  const { planVersionId } = target;
  const { productId, stripePriceId, price } = mapping;
  const current = yield* productState(tx, tables, target);
  if (Option.isSome(current.productId) && current.productId.value !== productId)
    return yield* new MappingConflict({ planVersionId, field: "stripeProductId" });
  const existing = Array.findFirst(current.rows, (row) => matches(row, price));
  if (Option.isSome(existing)) {
    if (existing.value.stripePriceId === stripePriceId) return;
    return yield* new MappingConflict({ planVersionId, field: "stripePriceId" });
  }
  yield* tx.insert(tables.synza_stripe_plan, {
    planVersionId,
    stripeProductId: productId,
    stripePriceId,
    billingInterval: price.interval,
    billingIntervalCount: price.intervalCount ?? null,
  });
  if (current.missing.length === 1) yield* onReady(tx);
});

export const readMappings = (tx: JazzTransaction, tables: Tables, planVersionId: string) =>
  Effect.map(validatedMappings(tx, tables, planVersionId), ({ choices }) => choices);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const validatedMappings = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  planVersionId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_plan.where({ planVersionId }));
  if (hasProductConflict(rows))
    return yield* new MappingConflict({ planVersionId, field: "stripeProductId" });
  const choices = yield* Effect.fromResult(billingChoices(rows));
  return { rows, choices };
});

function hasProductConflict(rows: readonly SynzaStripePlan[]) {
  return rows.some(
    (row) => !row.stripeProductId.trim() || row.stripeProductId !== rows[0].stripeProductId,
  );
}

function billingChoices(
  rows: readonly SynzaStripePlan[],
): Result.Result<BillingChoice[], MappingConflict> {
  const choices: BillingChoice[] = [];
  for (const row of rows) {
    const { planVersionId, billingInterval: interval, billingIntervalCount: count } = row;
    const conflict = (field: string) => Result.fail(new MappingConflict({ planVersionId, field }));
    if (!row.stripePriceId.trim()) return conflict("stripePriceId");
    if (choices.some((choice) => matches(row, choice))) return conflict("duplicate billing cycle");
    if (interval === "once" && count === null) choices.push({ interval });
    else if (interval !== "once" && count !== null && count > 0)
      choices.push({ interval, intervalCount: count });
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
