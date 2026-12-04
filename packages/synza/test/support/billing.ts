import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { app } from "../../../stripe/src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../../stripe/src/jazz/managed-app/jazz.permissions.json";

// Reuse the generated complete billing app. This opens only a local memory authority.
export async function billingStorage() {
  const jazz = await createJazz({ app, permissions, store: memory() }).ready();
  return { jazz, db: Jazz.fromDb(jazz.db), tables: app };
}
