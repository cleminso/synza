import { resolve } from "node:path";

import { Effect } from "effect";
import { createJiti } from "jiti";

import type { SynzaConfig } from "synza";
import { resolveSynzaDefinition } from "synza/plugin";

export class GenerationError extends Error {
  readonly _tag = "GenerationError";
  override readonly name = "GenerationError";
}

export const loadConfiguration = Effect.fn("synza.loadConfiguration")(function* (file: string) {
  const config = resolve(file);
  type LoadedConfiguration = {
    configuration: Record<string, unknown>;
    validateCatalog: (plans: SynzaConfig["plans"]) => void;
  };
  const loaded = yield* Effect.tryPromise({
    try: async () => {
      // Load declarations and their validator in one graph: the SDK brands declarations.
      const jiti = createJiti(config, {
        moduleCache: false,
        fsCache: false,
        // Select actual exports; merging default properties can fail before named precedence.
        interopDefault: false,
      });
      return (await jiti.evalModule(
        `import * as configuration from ${JSON.stringify(config)};
         export { configuration };
         export { validateCatalog } from "synza/effect";`,
        { filename: `${config}.synza-cli.ts`, async: true },
      )) as LoadedConfiguration;
    },
    catch: (cause) =>
      new GenerationError(
        `Cannot load configuration ${config}. Check its exports and imports. Configuration imports execute trusted host code.`,
        { cause },
      ),
  });
  const billingOptions = yield* Effect.try({
    try: () => {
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
      } catch (cause) {
        throw new GenerationError("Invalid billing catalog.", { cause });
      }
      return options as SynzaConfig;
    },
    catch: (cause) =>
      cause instanceof GenerationError
        ? cause
        : new GenerationError("Invalid billing configuration.", { cause }),
  });
  const definition = yield* resolveSynzaDefinition(billingOptions);
  return { billingOptions, definition, publicationTarget: loaded.configuration.publicationTarget };
});
