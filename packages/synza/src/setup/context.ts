/* Share stable resources across operations, never request facts or transaction state. */
import { Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import type { ProviderFailure } from "#api/failure.ts";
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
    trustedReturnOrigins,
    returnUrlBase,
    basePath,
    trustedRequestOrigins,
    identify,
  } = options;
  // Mark only the provider's open error channel. Preserve the original values for recovery.
  const connected = (provider as PaymentProvider<ActionOf<O>, ProviderFailure>).connect(
    db,
    tables,
    catalog,
  );
  const ctx = {
    db,
    tables,
    plans,
    catalog,
    // Request URLs expose the encoded pathname. Keep the host option unencoded.
    basePath: new URL(basePath, "https://synza.invalid").pathname,
    trustedRequestOrigins,
    identify,
    on: options.on,
    validateAction: Schema.decodeUnknownEffect(Schema.toType(provider.actionSchema), {
      onExcessProperty: "error",
    }),
    storage: { type: options.storage.type, appId },
    provider: connected,
    destination: provider.destination,
    destinations: { trustedReturnOrigins, returnUrlBase },
  };
  return ctx;
}

export type BillingContext<O extends SynzaOptions = SynzaOptions> = ReturnType<
  typeof createBillingContext<O>
>;
