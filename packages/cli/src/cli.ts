import { Console, Effect } from "effect";
import { CliError, Command, Flag } from "effect/cli";

import { generate } from "./generate.ts";
import { publish } from "./publish.ts";
import { replay } from "./replay.ts";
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

const publishCommand = Command.make(
  "publish",
  {
    config: Flag.String("config").pipe(Flag.withDefault("./billingOptions.ts")),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    yes: Flag.Boolean("yes").pipe(Flag.withDefault(false)),
  },
  (options) =>
    publish(options).pipe(
      // @effect-diagnostics-next-line unstableApiUsage:off Native CLI error rendering is covered by command checks.
      Effect.mapError((error) => Object.assign(error, { [CliError.userMessage]: error.message })),
    ),
).pipe(
  Command.withDescription("Preview and publish catalog data without starting billing processing."),
);

const replayCommand = Command.make(
  "replay",
  {
    event: Flag.String("event"),
    url: Flag.String("url"),
    yes: Flag.Boolean("yes").pipe(Flag.withDefault(false)),
  },
  (options) =>
    replay(options).pipe(
      // @effect-diagnostics-next-line unstableApiUsage:off Native CLI error rendering is covered by command checks.
      Effect.mapError((error) => Object.assign(error, { [CliError.userMessage]: error.message })),
    ),
).pipe(
  Command.withDescription("Replay one test Stripe event through a signed local webhook delivery."),
);

export const command = Command.make("synza").pipe(
  Command.withSubcommands([generateCommand, publishCommand, replayCommand]),
);
