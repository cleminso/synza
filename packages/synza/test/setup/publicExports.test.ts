import { assert, describe, it } from "@effect/vitest";
import * as synza from "synza";
import * as synzaEffect from "synza/effect";

// @lat: [[setup#Integration configuration and lifecycle]]
describe("setup API containment", () => {
  it("keeps operation binding and processor controls internal", () => {
    for (const surface of [synza, synzaEffect]) {
      assert.notProperty(surface, "bindSynzaOperations");
      assert.notProperty(surface, "startSynzaRuntime");
      assert.notProperty(surface, "startSynzaOperations");
      assert.notProperty(surface, "resolveSynzaDefinition");
      assert.notProperty(surface, "validateBillingCompatibility");
      assert.notProperty(surface, "upsertCustomerWithNotification");
      assert.notProperty(surface, "notifySubscriptionChange");
    }
  });
});
