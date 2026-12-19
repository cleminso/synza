/* Share stable resources across operations, never request facts or transaction state. */
import type { JazzDb } from "jazz-tools/effect";

import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import { notify } from "#notifications.ts";
import { purchaseResponse } from "#purchase/response.ts";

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
  return {
    db,
    tables,
    plans,
    catalog,
    basePath,
    approvedRequestOrigins,
    identify,
    purchaseResponse: purchaseResponse(provider.actionSchema),
    storage: { type: options.storage.type, appId },
    provider: provider.connect(db, tables, (event) => notify(options.on, event)),
    destination: provider.destination,
    destinations: { approvedReturnOrigins, returnUrlBase },
  };
}

export type BillingContext<O extends SynzaOptions = SynzaOptions> = ReturnType<
  typeof createBillingContext<O>
>;
