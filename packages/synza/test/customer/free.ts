import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
export const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "day" })],
});

export function freeSelectionContext(db: JazzDb, tables: typeof app, catalog: Catalog) {
  return {
    db,
    tables,
    catalog,
    destinations: { approvedReturnOrigins: [], returnUrlBase: undefined },
    get provider(): never {
      throw new Error("Free selection must not contact a provider");
    },
  };
}
