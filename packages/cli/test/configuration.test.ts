import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfiguration } from "../src/configuration.ts";
import { generate } from "../src/generation.ts";

const directories: string[] = [];
async function configuration(source: string) {
  const directory = await mkdtemp(join(import.meta.dirname, ".configuration-"));
  directories.push(directory);
  const file = join(directory, "options.ts");
  await writeFile(file, source);
  return file;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

const declarations = `
import { feature } from "synza";
import { plan } from "synza/catalog";
const enabled = feature({ id: "enabled", kind: "boolean" });
const options = {
  plans: [plan({ id: "free", includes: [enabled()] })],
  plugins: [{
    id: "local",
    tables: {},
    payment: { prepare() { throw new Error("must not prepare billing"); } },
  }],
};
export const publicationTarget = () => { throw new Error("must not open storage"); };
`;

describe("shared declaration configuration", () => {
  it.each([
    "export const billingOptions = options; export const billing = null; export default null;",
    "export const billing = options; export default null;",
    "export default options;",
  ])("loads cross-entry declarations without starting runtime: %s", async (exports) => {
    const file = await configuration(declarations + exports);
    const loaded = await Effect.runPromise(loadConfiguration(file));
    expect(loaded.billingOptions.plans[0]?.id).toBe("free");
    expect(Object.keys(loaded.definition.tables).length).toBeGreaterThan(0);
    expect(typeof loaded.publicationTarget).toBe("function");
  });

  it("does not fall through an invalid selected export or replace output", async () => {
    const config = await configuration(
      declarations + "export const billingOptions = null; export default options;",
    );
    const output = join(config, "..", "generated.ts");
    await writeFile(output, "keep");
    await expect(Effect.runPromise(generate({ config, output, yes: true }))).rejects.toThrow(
      "Config must export",
    );
    expect(await readFile(output, "utf8")).toBe("keep");
  });

  it("rejects structural declarations that bypass the factory authority", async () => {
    const file = await configuration(
      declarations +
        `
options.plans = [{ id: "forged", includes: [], isDefault: false, price: null }];
export default options;`,
    );
    await expect(Effect.runPromise(loadConfiguration(file))).rejects.toThrow(
      "Invalid billing catalog",
    );
  });
});
