#!/usr/bin/env node
/* Run one Synza developer command with scoped Node services. */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Console, Effect, Result } from "effect";
import { CliError, Command } from "effect/cli";

import { init } from "./init.ts";
import { push } from "./push.ts";
import { replay } from "./replay.ts";
import { status } from "./status.ts";

const synza = Command.make("synza").pipe(Command.withSubcommands([init, push, status, replay]));
Command.run(synza, { version: "0.0.0" }).pipe(
  Effect.provide(NodeServices.layer),
  Effect.catchCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    process.exitCode = 1;
    const error = Cause.findError(cause);
    if (Result.isSuccess(error) && CliError.isCliError(error.success)) return Effect.void;
    return Console.error("Synza could not complete the command.");
  }),
  NodeRuntime.runMain,
);
