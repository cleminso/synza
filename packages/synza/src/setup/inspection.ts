/* Check billing definitions without opening the store or querying Jazz administration. */
import { Effect } from "effect";

import type { SynzaOptions } from "./options.ts";
import { checkProviderSchema } from "./storage.ts";

// @lat: [[cli#Commands]]
export const inspectStorage = Effect.fnUntraced(function* ({ provider }: SynzaOptions) {
  const compatible = yield* Effect.isSuccess(checkProviderSchema(provider));
  return {
    providerSchema: { status: compatible ? "ok" : "failed" },
    connectivity: { status: "unavailable", detail: "storage not opened" },
    migrations: { status: "unavailable", detail: "inspect with Jazz tooling" },
  } as const;
});
