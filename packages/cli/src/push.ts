/* Authorize Jazz preparation before previewing and confirming catalog publication. */
import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { SynzaError } from "synza/effect";

import { loadConfiguration, projectFlags } from "./configuration.ts";
import { confirm, problem } from "./interaction.ts";

const preparation =
  "Push prepares Jazz storage and publishes pending schema, permission and migration changes.\n" +
  "Preview skips catalog publication only. " +
  "Failure does not roll back storage changes. Retry interrupted setup with the same bundle.";

// @lat: [[cli#Storage authorization and preview]]
export const push = Command.make(
  "push",
  {
    ...projectFlags,
    preview: Flag.Boolean("preview").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Prepare storage but do not publish the catalog"),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withAlias("y"),
      Flag.withDefault(false),
      Flag.withDescription("Approve the selected mode"),
    ),
  },
  Effect.fnUntraced(function* (flags) {
    const { options, path, publishCatalog } = yield* loadConfiguration(flags);
    if (options.storage.type === "memory")
      return yield* problem("Publish Memory catalogs through the running billing instance.");
    yield* Console.log(`${path} (${options.storage.type})\n${preparation}`);
    if (!flags.yes && !(yield* confirm("Prepare storage?"))) {
      yield* Console.log("Cancelled before storage preparation.");
      return;
    }
    const result = yield* publishCatalog(
      Effect.fnUntraced(function* (preview) {
        yield* Console.log(
          `Catalog preview (${preview.currency})\n${preview.storage.type}: ${preview.storage.appId}\nProvider: ${preview.destination}`,
        );
        for (const { action, plan, version, missing } of preview.plans) {
          yield* Console.log(
            `${action} ${plan.id}${version === undefined ? "" : ` v${version}`} ${JSON.stringify({ plan, missing })}`,
          );
        }
        if (flags.preview) return false;
        return (
          flags.yes ||
          (yield* confirm("Publish the catalog and create missing provider resources?"))
        );
      }),
    ).pipe(
      Effect.mapError((error) =>
        error instanceof SynzaError
          ? problem(
              `${error.code}: ${error.message} Run synza push --preview before retrying.`,
              error,
            )
          : error,
      ),
    );
    for (const warning of result.warnings)
      yield* Console.warn(`${warning.planId}: provider display update ${warning.display}.`);
    yield* Console.log(
      result.published ? "Catalog published." : "Storage prepared. Catalog not published.",
    );
  }),
).pipe(
  Command.withDescription("Prepare Jazz storage, preview the catalog and confirm publication."),
);
