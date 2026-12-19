/* Share stable resources across operations, never request facts or transaction state. */
import type { JazzDb } from "jazz-tools/effect";

import { notifications } from "#customer/notifications.ts";
import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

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
    on,
  } = options;
  const operations = provider.connect(db, tables);
  return {
    db,
    tables,
    plans,
    catalog,
    basePath,
    approvedRequestOrigins,
    identify,
    storage: { type: options.storage.type, appId },
    provider: operations,
    destination: provider.destination,
    errorCode: provider.errorCode,
    destinations: { approvedReturnOrigins, returnUrlBase },
    notify: notifications(db, tables, on, operations.customer.observations),
  };
}

export type BillingContext<O extends SynzaOptions = SynzaOptions> = Omit<
  ReturnType<typeof createBillingContext<O>>,
  "notify"
> & {
  readonly notify?: ReturnType<typeof notifications>;
};
