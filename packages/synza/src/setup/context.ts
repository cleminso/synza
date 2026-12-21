/* Share stable resources across operations, never request facts or transaction state. */
import type { JazzDb } from "jazz-tools/effect";

import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import { purchaseResponse } from "#purchase/response.ts";
import { subscribeResponse } from "#subscription/api.ts";

import type { ResolvedOptions, SynzaOptions } from "./options.ts";

export function createBillingContext<O extends SynzaOptions>(
  options: ResolvedOptions<O>,
  catalog: Catalog,
  db: JazzDb,
  tables: typeof app,
  appId: string,
) {
  const {
    provider,
    plans,
    approvedReturnOrigins,
    returnUrlBase,
    basePath,
    approvedRequestOrigins,
    identify,
  } = options;
  const connected = provider.connect(db, tables, catalog);
  return {
    db,
    tables,
    plans,
    catalog,
    basePath,
    approvedRequestOrigins,
    identify,
    on: options.on,
    purchaseResponse: purchaseResponse(provider.actionSchema),
    subscribeResponse: subscribeResponse(provider.actionSchema),
    storage: { type: options.storage.type, appId },
    provider: connected,
    destination: provider.destination,
    destinations: { approvedReturnOrigins, returnUrlBase },
  };
}

export type BillingContext<O extends SynzaOptions = SynzaOptions> = ReturnType<
  typeof createBillingContext<O>
>;

export type BillingStore = Pick<BillingContext, "db" | "tables">;

export type CustomerContext = BillingStore & {
  readonly on?: BillingContext["on"];
  readonly provider: {
    readonly subscription: Pick<BillingContext["provider"]["subscription"], "observations">;
  };
};

export type PaymentContext = CustomerContext &
  Pick<BillingContext, "catalog" | "destinations"> & {
    readonly provider: Pick<BillingContext["provider"], "catalog">;
  };
