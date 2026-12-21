import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
export const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "day" })],
});

export function freeSelectionContext(
  db: JazzDb,
  tables: typeof app,
  catalog: Catalog,
): BillingContext {
  return {
    db,
    tables,
    catalog,
    plans: catalog.entries.map((entry) => entry.plan),
    storage: { type: "host", appId: "test" },
    basePath: "/synza",
    approvedRequestOrigins: [],
    identify: undefined,
    destination: "test",
    get validateAction(): never {
      throw Error("Free selection must not require a payment action");
    },
    on: undefined,
    destinations: { approvedReturnOrigins: [], returnUrlBase: undefined },
    get provider(): never {
      throw new Error("Free selection must not contact a provider");
    },
  };
}
