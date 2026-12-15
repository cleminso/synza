/* Resolve the host configuration without starting the billing runtime. */
import type { ResolvedOptions, SynzaOptions } from "./options.ts";
import { resolveSynzaDefinition } from "./plugin.ts";

export interface Billing<Options extends SynzaOptions> {
  readonly options: ResolvedOptions<Options>;
}

// @lat: [[runtime#Runtime lifetime]]
export function createSynza<const Options extends SynzaOptions>(options: Options): Billing<Options>;
export function createSynza(options: SynzaOptions) {
  const definition = resolveSynzaDefinition(options);
  return { options: definition.options };
}
