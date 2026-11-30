import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { generate } from "./generate.ts";
import { GenerationError } from "./schema.ts";

const generateCommand = Command.make(
  "generate",
  {
    config: Flag.String("config").pipe(Flag.withDefault("./billingOptions.ts")),
    output: Flag.String("output").pipe(Flag.withDefault("./billingSchemas.ts")),
    yes: Flag.Boolean("yes").pipe(Flag.withDefault(false)),
  },
  Effect.fn("synza.generate")(function* (options) {
    const result = yield* Effect.tryPromise({
      try: () => generate(options),
      catch: (cause) =>
        cause instanceof GenerationError
          ? cause
          : new GenerationError(cause instanceof Error ? cause.message : "Generation failed."),
    });
    yield* Console.log(
      result === "unchanged" ? "Billing schemas are unchanged." : "Billing schemas written.",
    );
  }),
).pipe(
  Command.withDescription("Generate billing tables and deny permissions from trusted host code."),
);

export const command = Command.make("synza").pipe(Command.withSubcommands([generateCommand]));
