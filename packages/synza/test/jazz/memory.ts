import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import type { CreateJazzOptions } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

export { app };

export const memoryDatabase = Effect.fnUntraced(function* (
  options: Pick<CreateJazzOptions, "app" | "permissions">,
) {
  const jazz = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ ...options, store: memory() })),
    (backend) => Effect.promise(() => backend.close()),
  );
  yield* Effect.promise(() => jazz.ready());
  const client = yield* Effect.promise(() => jazz.createClient());
  return Jazz.fromDb(client.db);
});

export const database = memoryDatabase({ app, permissions });
