/* Scaffold a billing project without opening Jazz or contacting Stripe. */
import { Console, Effect, Path } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { projectFlags } from "./configuration.ts";
import { project, write } from "./init/project.ts";
import { credentials, hostSteps } from "./init/templates.ts";
import { confirm, problem } from "./interaction.ts";

// @lat: [[cli#Non-interactive approval]]
export const init = Command.make(
  "init",
  {
    cwd: projectFlags.cwd,
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Approve writes and selected installation."),
    ),
    install: Flag.Boolean("install").pipe(
      Flag.withDefault(true),
      Flag.withDescription("Use --no-install to skip installation."),
    ),
    storage: Flag.Literals("storage", ["host", "sqlite", "remote"]).pipe(
      Flag.withDefault("sqlite"),
      Flag.withDescription(
        "host: use your application's Jazz backend and generated app. sqlite or remote: Synza manages Jazz.",
      ),
    ),
    replace: Flag.String("replace").pipe(
      Flag.withDefault(""),
      Flag.withDescription("Replace one exact project-relative scaffold file."),
    ),
  },
  Effect.fnUntraced(function* (options) {
    const cwd = (yield* Path.Path).resolve(options.cwd);
    const { writes, preserved, missing, manager, endpoint, manual } = yield* project(
      cwd,
      options.storage,
      options.replace,
    ).pipe(
      Effect.mapError((error) =>
        CliError.isCliError(error)
          ? error
          : problem("Cannot plan setup. Check package.json and scaffold paths.", error),
      ),
    );
    for (const path of preserved)
      yield* Console.log(`Preserved ${path}. Review it or use --replace ${path}.`);
    if (writes.length) {
      const paths = writes.map((file) => file.path).join(", ");
      if (!options.yes && !(yield* confirm(`Write ${paths}?`))) return;
      yield* write(cwd, writes).pipe(
        Effect.mapError((error) =>
          CliError.isCliError(error)
            ? error
            : problem("Could not write scaffold. Check project files and permissions.", error),
        ),
      );
      yield* Console.log(`Wrote ${paths}.`);
    }
    if (missing.length) {
      const args = [manager === "npm" ? "install" : "add", ...missing];
      const command = [manager, ...args].join(" ");
      if (options.install && (options.yes || (yield* confirm(`Run ${command}?`)))) {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const status = yield* spawner
          .exitCode(
            ChildProcess.make(manager, args, {
              cwd,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.mapError((cause) => problem(`Could not run ${command}.`, cause)));
        if (status !== 0)
          return yield* problem(`Installation failed. Run ${command} manually.`, status);
      } else yield* Console.log(`Install dependencies: ${command}`);
    }
    if (manual) {
      yield* Console.log(`Keep ${manual}. Wire the billing instance and client types manually.`);
      if (manual.includes("billingOptions."))
        yield* Console.log(
          "Import your options in billing.ts and export const billing = createSynza(billingOptions).",
        );
      yield* Console.log("Match the client baseURL and route to your configured basePath.");
    }
    if (!endpoint)
      yield* Console.log(
        "Mount POST /api/synza/* and forward the original Request to billing.handler(request).",
      );
    else if (endpoint.guidance) yield* Console.log(endpoint.guidance);
    yield* Console.log(
      `Set test credentials in .env.local:\n${credentials(options.storage)}Configure identify for Customer authentication and authorization before using browser commands.`,
    );
    if (options.storage === "host") yield* Console.log(hostSteps);
    yield* Console.log("Review the catalog and storage configuration before synza push.");
  }),
).pipe(Command.withDescription("Scaffold Synza billing files and offer to install dependencies."));
