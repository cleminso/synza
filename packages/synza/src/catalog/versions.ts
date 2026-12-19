/* Identify normalized commercial terms independently of host policies and provider resources. */
import { hash } from "node:crypto";

import type { BillingReads } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import type { Plan } from "./declarations.ts";

export interface Catalog {
  readonly currency: Currency;
  readonly entries: readonly CatalogEntry[];
}

export interface CatalogEntry {
  readonly plan: Plan;
  readonly commercialHash: string;
}

export function prepareCatalog(plans: readonly Plan[], currency: Currency): Catalog {
  return {
    currency,
    entries: plans.map((plan) => ({ plan, commercialHash: commercialHash(plan, currency) })),
  };
}

// @lat: [[catalog#Publish and update Plans#Plan versions]]
function commercialHash(plan: Plan, currency: Currency) {
  const choices = (plan.prices ?? [])
    .map((price) =>
      JSON.stringify([price.interval, price.intervalCount ?? null, price.amountCents]),
    )
    .sort();
  const includes = plan.includes
    .map((item) =>
      JSON.stringify([
        item.id,
        item.kind,
        item.unit ?? null,
        item.limit?.toString() ?? null,
        item.reset ?? null,
      ]),
    )
    .sort();
  return hash(
    "sha256",
    JSON.stringify([plan.group ?? null, plan.prices ? currency : null, choices, includes]),
  );
}

export function findVersion(
  tx: BillingReads,
  tables: Pick<typeof app, "synza_plan_version">,
  { plan, commercialHash }: CatalogEntry,
) {
  // Serializable retention enforces uniqueness. The composite index only serves the lookup.
  return tx.one(tables.synza_plan_version.where({ planId: plan.id, commercialHash }));
}

export function sameBillingChoice(a: BillingChoice, b: BillingChoice) {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}

export type BillingChoice =
  | { readonly interval: "once"; readonly intervalCount?: never }
  | { readonly interval: "month" | "year"; readonly intervalCount: number };
