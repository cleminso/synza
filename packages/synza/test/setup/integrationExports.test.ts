import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";

const entryPoints = [
  ["synza/catalog", "./src/catalog/index.ts"],
  ["synza/customer", "./src/customer/index.ts"],
  ["synza/subscription", "./src/subscription/index.ts"],
  ["synza/entitlement", "./src/entitlement/index.ts"],
  ["synza/billing", "./src/billing/index.ts"],
  ["synza/error", "./src/error/index.ts"],
  ["synza/jazz", "./src/jazz/index.ts"],
  ["synza/http", "./src/http/index.ts"],
  ["synza/plugin", "./src/setup/synza.plugin.ts"],
] as const;

// @lat: [[setup#Integration configuration and lifecycle#Package-integration interfaces]]
describe("package-integration exports", () => {
  it("resolves private test aliases to the owning Synza modules", async () => {
    for (const file of ["createSynza.ts", "synza.binding.ts", "synza.runtime.ts"]) {
      const specifier = `#test/synza/${file}`;
      const aliased = await import(specifier);
      const owner = await import(new URL(`../../src/setup/${file}`, import.meta.url).href);
      assert.strictEqual(aliased, owner, file);
    }
  });

  it("resolves Vite package exports and internal aliases to their owning source modules", async () => {
    for (const [specifier, source] of entryPoints) {
      const exported = await import(specifier);
      const owner = await import(new URL(source, new URL("../..", import.meta.url)).href);
      assert.strictEqual(exported, owner, specifier);
      const internal = await import(source.replace("./src/", "#"));
      assert.strictEqual(internal, owner, source);
    }
  });

  it("resolves package exports and internal aliases in plain Node without a loader", () => {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { strictEqual } from "node:assert";
         for (const [specifier, source] of ${JSON.stringify(entryPoints)}) {
           strictEqual(await import(specifier), await import(source), specifier);
           strictEqual(await import(source.replace("./src/", "#")), await import(source), source);
         }`,
      ],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), timeout: 10_000 },
    );
  });
});
