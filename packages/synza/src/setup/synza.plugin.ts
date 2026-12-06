import { Effect, type Scope } from "effect";
import type { WasmSchema, schema as s } from "jazz-tools";
import type { CreateJazzOptions, Jazz } from "jazz-tools/backend";
import type { JazzDb } from "jazz-tools/effect";

import type { BillingReads } from "#billing/read.ts";
import type { PlanDeclaration } from "#catalog/declarations.ts";
import type { RetainedPlanVersion } from "#catalog/versions.ts";
import type { CustomerProvider } from "#customers/integration.ts";
import type { SubscriptionCallbacks } from "#customers/notify.ts";
import type { CreateCustomerPortalSession } from "#customers/portal.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { billingTables } from "#jazz/billing.schema.ts";
import type { startSynzaRuntime } from "#runtime/admission.ts";
import type { SynzaContext } from "#runtime/create.ts";
import type { PurchaseIntegration } from "#subscriptions/selection.ts";
import type { BillingHttpHandler } from "#transport/handler.ts";

export { acquirePublicationStorage } from "#runtime/storage.ts";
export type { PublicationTarget } from "#runtime/storage.ts";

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
  readonly customerProvider: CustomerProvider;
  readonly purchaseIntegration: PurchaseIntegration<SynzaError>;
  readonly billingReads: BillingReads;
  readonly createCustomerPortalSession: CreateCustomerPortalSession;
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
