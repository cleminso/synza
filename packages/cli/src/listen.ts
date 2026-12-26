/* Forward new test events to an existing local handler through Stripe CLI. */
import { Console, Effect, Redacted } from "effect";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { loadConfiguration, projectFlags } from "./configuration.ts";
import { problem } from "./interaction.ts";
import { forwardTo } from "./localWebhook.ts";

// @lat: [[webhookDelivery#Local listening]]
export const listen = Command.make(
  "listen",
  { ...projectFlags, forwardTo },
  Effect.fnUntraced(function* (flags) {
    const { options } = yield* loadConfiguration(flags);
    if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test")
      return yield* problem("Listen requires NODE_ENV=development or NODE_ENV=test.");
    const prepareTestListener = options.provider.development?.prepareTestListener;
    if (!prepareTestListener)
      return yield* problem("This provider does not support local listening.");
    const key = Redacted.make(process.env.STRIPE_SECRET_KEY ?? "");
    const { events, apiVersion } = yield* prepareTestListener(key).pipe(
      Effect.mapError((error) => problem(error.userMessage, error)),
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* Console.log(
      `Starting Stripe CLI. The local handler requires the Stripe CLI signing secret and snapshot version ${apiVersion}.`,
    );
    // Stripe CLI prints its signing secret on startup. Never relay child output.
    const command = ChildProcess.make(
      "stripe",
      [
        "listen",
        "--skip-update",
        "--events-from",
        "@self",
        "--events",
        events.join(","),
        "--forward-to",
        flags.forwardTo.href,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
          STRIPE_DEVICE_NAME: process.env.STRIPE_DEVICE_NAME,
          STRIPE_API_KEY: key,
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        forceKillAfter: "5 seconds",
      },
    );
    const code = yield* spawner
      .exitCode(command)
      .pipe(
        Effect.mapError((cause) =>
          problem("Cannot run Stripe CLI. Check that stripe is installed and on PATH.", cause),
        ),
      );
    if (code !== 0)
      return yield* problem(
        `Stripe CLI exited with code ${code}. Check the test key and Stripe CLI version.`,
      );
  }),
).pipe(Command.withDescription("Forward new Stripe test events to a local HTTP webhook."));
