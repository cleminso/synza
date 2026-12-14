import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

export { app };

export const database = Effect.gen(function* () {
  const jazz = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (backend) => Effect.promise(() => backend.close()),
  );
  yield* Effect.promise(() => jazz.ready());
  return Jazz.fromDb(jazz.db);
});
