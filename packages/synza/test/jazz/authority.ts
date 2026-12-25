import { Effect } from "effect";
import { createJazz, remote } from "jazz-tools/backend";
import type { CreateJazzOptions } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import { startLocalJazzServer } from "jazz-tools/testing";

export const authorityClients = Effect.fnUntraced(function* ({
  app,
  permissions,
}: Pick<CreateJazzOptions, "app" | "permissions">) {
  const core = yield* Effect.acquireRelease(
    Effect.promise(() => startLocalJazzServer({ schema: app, permissions, inMemory: true })),
    (server) => Effect.promise(() => server.stop()),
  );
  const open = Effect.gen(function* () {
    const backend = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createJazz({
          app,
          permissions,
          store: remote({ url: core.url, appId: core.appId, secret: core.adminSecret }),
        }),
      ),
      (jazz) => Effect.promise(() => jazz.close()),
    );
    yield* Effect.promise(() => backend.ready());
    const client = yield* Effect.promise(() => backend.createClient());
    return Jazz.fromDb(client.db);
  });
  const left = yield* open;
  const right = yield* open;
  return { left, right };
});
