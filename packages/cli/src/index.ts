#!/usr/bin/env node
/* Run one Synza developer command with scoped Node services. */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Console, Effect } from "effect";
import { CliError, Command } from "effect/cli";

import { init } from "./init.ts";
import { listen } from "./listen.ts";
import { push } from "./push.ts";
import { replay } from "./replay.ts";
import { status } from "./status.ts";

const synza = Command.make("synza").pipe(
  Command.withSubcommands([init, push, status, listen, replay]),
);
Command.run(synza, { version: "0.0.0" }).pipe(
  Effect.provide(NodeServices.layer),
  // Command.run renders CLI errors.
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) || CliError.isCliError(Cause.squash(cause))
      ? Effect.void
      : Console.error("Synza could not complete the command."),
  ),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
