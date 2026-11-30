import { Effect, type Scope } from "effect";
import type { WasmSchema, schema as s } from "jazz-tools";
import type { CreateJazzOptions, Jazz } from "jazz-tools/backend";
import type { JazzDb } from "jazz-tools/effect";

import type { PlanDeclaration, RetainedPlanVersion } from "#catalog/catalog.model.ts";
import { SynzaError } from "#error/synzaError.ts";
import type { BillingHttpHandler } from "#http/billing.handler.ts";
import { billingTables } from "#jazz/billing.schema.ts";
import type { SubscriptionCallbacks } from "#subscription/callbacks.service.ts";

import type { SynzaContext, SynzaIntegration } from "./synza.binding.ts";
import type { startSynzaRuntime } from "./synza.runtime.ts";

export { acquirePublicationStorage } from "./synza.storage.ts";
export type { PublicationTarget } from "./synza.storage.ts";

export type BillingTable = Pick<
  s.Table,
  | "__jazzTableDefinition"
  | "columns"
  | "relations"
  | "indexedColumns"
  | "compositeIndexes"
  | "branchColumns"
  | "historyRetention"
>;
export type BillingDefinitions = Readonly<Record<string, BillingTable>>;
export type BillingApp = { readonly wasmSchema: WasmSchema } & SynzaContext["tables"];

// @lat: [[setup#Integration configuration and lifecycle#Plugin configuration]]
// Package-owned preparation supplies capabilities; it cannot replace core commands.
export type PreparedPayment = {
  readonly integration: SynzaIntegration;
  readonly processor: Parameters<typeof startSynzaRuntime>[0];
  readonly handler: BillingHttpHandler;
};

export type CatalogPublicationPreview = {
  readonly destination: { readonly accountId: string; readonly livemode: boolean } | null;
  readonly currency: "usd" | "eur";
  readonly taxTreatment: "inclusive" | "exclusive" | null;
  readonly plans: readonly {
    readonly planId: string;
    readonly version: bigint;
    readonly change: "createVersion" | "rename" | "keep";
    readonly publication: "ready" | "incomplete" | "blocked";
    readonly reason?: string | undefined;
  }[];
};

export type SynzaPlugin = {
  readonly id: string;
  readonly tables: BillingDefinitions;
  readonly payment?:
    | {
        readonly loadApp?:
          | (() => Promise<{
              readonly app: BillingApp;
              readonly permissions: CreateJazzOptions["permissions"];
            }>)
          | undefined;
        readonly catalog?:
          | ((context: {
              readonly jazz: Jazz;
              readonly app: BillingApp;
              readonly plans: readonly PlanDeclaration[];
            }) => Effect.Effect<
              {
                readonly preview: Effect.Effect<CatalogPublicationPreview, SynzaError>;
                readonly publish: Effect.Effect<readonly RetainedPlanVersion[], SynzaError>;
              },
              SynzaError
            >)
          | undefined;
        readonly prepare: (context: {
          readonly db: JazzDb;
          readonly app: BillingApp;
          readonly on?: SubscriptionCallbacks | undefined;
        }) => Effect.Effect<PreparedPayment, SynzaError, Scope.Scope>;
      }
    | undefined;
};

export const resolveSynzaDefinition = (options: { readonly plugins: readonly SynzaPlugin[] }) =>
  Effect.try({
    try: () => collectDefinition(options),
    catch: (cause) =>
      cause instanceof SynzaError
        ? cause
        : new SynzaError({
            code: "INVALID_INPUT",
            message: "Invalid billing configuration.",
          }),
  });

function collectDefinition(options: { readonly plugins: readonly SynzaPlugin[] }) {
  if (!Array.isArray(options.plugins)) {
    throw new SynzaError({ code: "INVALID_INPUT", message: "Plugins must be an array." });
  }
  const tables: Record<string, BillingTable> = { ...billingTables };
  const ids = new Set<string>();
  let payment: SynzaPlugin["payment"];
  const plugins: readonly SynzaPlugin[] = options.plugins;
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.id !== "string" || !plugin.id.trim() || ids.has(plugin.id)) {
      throw new SynzaError({
        code: "INVALID_INPUT",
        message: "Plugin identifiers must be unique and nonblank.",
      });
    }
    ids.add(plugin.id);
    for (const [name, table] of Object.entries(plugin.tables)) {
      if (Object.hasOwn(tables, name)) {
        throw new SynzaError({
          code: "INVALID_INPUT",
          message: `Plugin table collision: ${name}.`,
        });
      }
      tables[name] = table;
    }
    if (plugin.payment) {
      if (payment || typeof plugin.payment.prepare !== "function") {
        throw new SynzaError({
          code: "INVALID_INPUT",
          message: "Configure exactly one payment-provider plugin.",
        });
      }
      payment = plugin.payment;
    }
  }
  if (!payment)
    throw new SynzaError({
      code: "INVALID_INPUT",
      message: "Configure exactly one payment-provider plugin.",
    });
  return { tables, payment };
}
