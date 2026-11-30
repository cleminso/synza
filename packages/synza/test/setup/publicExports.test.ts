import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";

import * as synza from "synza";
import * as synzaEffect from "synza/effect";

import { feature, plan } from "#catalog/catalog.model.ts";
import { SynzaError } from "#error/synzaError.ts";

// @lat: [[setup#Integration configuration and lifecycle]]
describe("setup API containment", () => {
  it("shares declarations and errors across host entry points", () => {
    assert.strictEqual(SynzaError, synza.SynzaError);
    assert.strictEqual(SynzaError, synzaEffect.SynzaError);
    assert.strictEqual(feature, synza.feature);
    assert.strictEqual(plan, synza.plan);
  });

  it("resolves package imports in plain Node without a loader", () => {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { strictEqual } from "node:assert";
         import { SynzaError } from "./src/error/synzaError.ts";
         import { SynzaError as HostSynzaError } from "synza/effect";
         strictEqual(SynzaError, HostSynzaError);`,
      ],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), timeout: 10_000 },
    );
  });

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
