import { resolve } from "node:path";

import { Effect } from "effect";
import { createJiti } from "jiti";

import type { SynzaConfig } from "synza";
import { resolveSynzaDefinition } from "synza/plugin";

import { GenerationError } from "./schema.ts";

export async function loadConfiguration(file: string) {
  const config = resolve(file);
  let loaded: {
    configuration: Record<string, unknown>;
    validateCatalog: (plans: SynzaConfig["plans"]) => void;
  };
  try {
    // Load declarations and their validator in one graph: the SDK brands declarations.
    const jiti = createJiti(config, { moduleCache: false, fsCache: false });
    loaded = (await jiti.evalModule(
      `import * as configuration from ${JSON.stringify(config)};
       export { configuration };
       export { validateCatalog } from "synza/effect";`,
      { filename: `${config}.synza-cli.ts`, async: true },
    )) as typeof loaded;
  } catch {
    throw new GenerationError(
      `Cannot load configuration ${config}. Check its exports and imports. Configuration imports execute trusted host code.`,
    );
  }
  const imported = loaded.configuration;
  const options = Object.hasOwn(imported, "billingOptions")
    ? imported.billingOptions
    : Object.hasOwn(imported, "billing")
      ? imported.billing
      : imported.default;
  if (
    typeof options !== "object" ||
    options === null ||
    !("plugins" in options) ||
    !("plans" in options)
  ) {
    throw new GenerationError(
      "Config must export billingOptions, billing, or default configuration with plans and plugins.",
    );
  }
  if (!Array.isArray(options.plans)) throw new GenerationError("Plans must be an array.");
  try {
    loaded.validateCatalog(options.plans);
  } catch {
    throw new GenerationError("Invalid billing catalog.");
  }
  const billingOptions = options as SynzaConfig;
  const definition = await Effect.runPromise(resolveSynzaDefinition(billingOptions));
  return { billingOptions, definition, publicationTarget: imported.publicationTarget };
}
