/* Share the backend and authentication client across routes and reloads. */
import { createJazz, sqlite, type BackendClientSession, type Jazz } from "jazz-tools/backend";

import { app } from "./jazz.generated.ts";
import permissions from "./jazz.permissions.json" with { type: "json" };

declare global {
  var __nextjsHostManagedJazz: Promise<Jazz> | undefined;
  var __nextjsAuthClient: Promise<BackendClientSession> | undefined;
}

export function authClient() {
  const pending = (globalThis.__nextjsAuthClient ??= jazz().then((backend) =>
    backend.createClient(),
  ));
  void pending.catch(() => {
    if (globalThis.__nextjsAuthClient === pending) globalThis.__nextjsAuthClient = undefined;
  });
  return pending;
}

export function jazz(): Promise<Jazz> {
  const pending = (globalThis.__nextjsHostManagedJazz ??= createJazz({
    app,
    permissions,
    store: sqlite({ path: process.env.JAZZ_SQLITE_PATH ?? ".jazz", blobs: "sqlite" }),
    authenticate: async (request) => {
      const { auth } = await import("./auth.ts");
      const session = await auth.api.getSession({ headers: request.headers });
      return session
        ? {
            userId: session.user.id,
            expiresAt: Math.floor(session.session.expiresAt.getTime() / 1_000),
          }
        : null;
    },
  }).ready());
  void pending.catch(() => {
    if (globalThis.__nextjsHostManagedJazz === pending) {
      globalThis.__nextjsHostManagedJazz = undefined;
    }
  });
  return pending;
}
