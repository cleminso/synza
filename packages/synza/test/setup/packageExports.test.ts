import { existsSync } from "node:fs";

import { assert, it } from "@effect/vitest";

import packageDefinition from "../../package.json" with { type: "json" };

// @lat: [[setup#Integration configuration and lifecycle]]
// Target interfaces must not appear as exports before their implementation exists.
it("exports only implemented package entry points", () => {
  const root = new URL("../../", import.meta.url);
  for (const entry of Object.values(packageDefinition.exports)) {
    assert.isTrue(existsSync(new URL(entry, root)), `Missing exported entry point: ${entry}`);
  }
});
