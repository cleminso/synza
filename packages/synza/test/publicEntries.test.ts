import { describe, expect, it } from "vitest";

import * as root from "synza";
import * as catalog from "synza/catalog";
import * as client from "synza/client";
import * as effect from "synza/effect";
import * as errors from "synza/error";
import * as jazz from "synza/jazz";
import * as schema from "synza/schema";

describe("public entry compatibility", () => {
  // @lat: [[application#Compatibility and replacement]]
  it("shares declaration registration and error identities across public entries", () => {
    expect(root.feature).toBe(catalog.feature);
    expect(root.plan).toBe(catalog.plan);
    expect(root.CatalogValidationError).toBe(catalog.CatalogValidationError);
    expect(root.SynzaError).toBe(effect.SynzaError);
    expect(root.SynzaError).toBe(client.SynzaError);
    expect(root.SynzaError).toBe(errors.SynzaError);
    const credits = root.feature({ id: "credits", kind: "metered", unit: "credit" });
    const declared = catalog.plan({
      id: "free",
      includes: [credits({ limit: 10, reset: "month" })],
    });
    expect(() => effect.validateCatalog([declared])).not.toThrow();
    expect(Object.isFrozen(declared)).toBe(true);
    expect(schema.billingTables).toBe(jazz.billingTables);
    expect(schema.billingPermissions).toBe(jazz.billingPermissions);
  });
});
