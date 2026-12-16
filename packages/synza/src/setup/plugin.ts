/* Resolve host and plugin tables into one billing definition. */
import type { schema as s } from "jazz-tools";

import { billingTables } from "#jazz/billing.schema.ts";

import { resolveOptions } from "./options.ts";
import type { ResolvedOptions } from "./options.ts";

export type { SynzaPlugin } from "./options.ts";
export type { Price } from "#catalog/declarations.ts";
export type { CatalogProvider, OnReady, PublicationTarget } from "#catalog/publication.ts";
export { MappingConflict } from "#catalog/selection.ts";
export type { BillingChoice } from "#catalog/versions.ts";
export { purchaseTerms, type PaymentState, type PurchaseTerms } from "#purchase/terms.ts";
export {
  completePaidStart,
  paidStartSelection,
  StaleObservation,
  type InvoiceProblem,
} from "#subscription/completion.ts";

export interface BillingDefinitions {
  readonly options: ResolvedOptions;
  readonly tables: Readonly<s.SchemaTables>;
}

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
export function resolveSynzaDefinition(input: unknown): BillingDefinitions {
  const options = resolveOptions(input);
  const ids = new Set<string>();
  const tables = new Map<string, s.SchemaTables[string]>(Object.entries(billingTables));
  let providers = 0;
  for (const plugin of options.plugins) {
    if (ids.has(plugin.id)) throw new Error(`Duplicate plugin: ${plugin.id}`);
    ids.add(plugin.id);
    if (plugin.payment) providers++;
    for (const [name, table] of Object.entries(plugin.tables)) {
      if (tables.has(name)) throw new Error(`Duplicate billing table: ${name}`);
      tables.set(name, table);
    }
  }
  if (providers !== 1) throw new Error("Expected exactly one payment provider");
  return { options, tables: Object.fromEntries(tables) };
}
