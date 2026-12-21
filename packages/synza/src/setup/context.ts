/* Share stable resources across operations, never request facts or transaction state. */
import { Schema } from "effect";
import type { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import type { ProviderFailure } from "#api/failure.ts";
import { notifyCustomer } from "#api/notifications.ts";
import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { ActionOf, ResolvedOptions, SynzaOptions } from "./options.ts";
import type { PaymentProvider } from "./provider.ts";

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
  // Mark only the provider's open error channel. Preserve the original values for recovery.
  const connected = (provider as PaymentProvider<ActionOf<O>, ProviderFailure>).connect(
    db,
    tables,
    catalog,
    (customerId): Effect.Effect<void> => notifyCustomer(ctx, customerId),
  );
  const ctx = {
    db,
    tables,
    plans,
    catalog,
    // Request URLs expose the encoded pathname. Keep the host option unencoded.
    basePath: new URL(basePath, "https://synza.invalid").pathname,
    approvedRequestOrigins,
    identify,
    on: options.on,
    validateAction: Schema.decodeUnknownEffect(Schema.toType(provider.actionSchema), {
      onExcessProperty: "error",
    }),
    storage: { type: options.storage.type, appId },
    provider: connected,
    destination: provider.destination,
    destinations: { approvedReturnOrigins, returnUrlBase },
  };
  return ctx;
}

export type BillingContext<O extends SynzaOptions = SynzaOptions> = ReturnType<
  typeof createBillingContext<O>
>;
