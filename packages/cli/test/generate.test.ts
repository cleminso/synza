import { readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { generate, writeGeneratedFile } from "#generate.ts";

import { createHostDirectory } from "./host.fixture.ts";

describe("generated file protection", () => {
  it("creates a missing file and does not rewrite identical bytes", async () => {
    const output = join(await createHostDirectory(), "billingSchemas.ts");
    await expect(writeGeneratedFile(output, "generated\n", false)).resolves.toBe("written");
    const before = await stat(output);
    await expect(writeGeneratedFile(output, "generated\n", false)).resolves.toBe("unchanged");
    expect((await stat(output)).mtimeMs).toBe(before.mtimeMs);
  });

  it("refuses changed output without --yes and replaces it with --yes", async () => {
    const output = join(await createHostDirectory(), "billingSchemas.ts");
    await writeFile(output, "host edits");
    await expect(writeGeneratedFile(output, "generated", false)).rejects.toThrow(/--yes/);
    expect(await readFile(output, "utf8")).toBe("host edits");
    await expect(writeGeneratedFile(output, "generated", true)).resolves.toBe("written");
    expect(await readFile(output, "utf8")).toBe("generated");
    expect(await readdir(join(output, ".."))).toEqual(["billingSchemas.ts"]);
  });

  it("does not follow an output symlink even with --yes", async () => {
    const output = join(await createHostDirectory(), "billingSchemas.ts");
    const target = join(output, "..", "host.ts");
    await writeFile(target, "host source");
    await symlink(target, output);
    await expect(writeGeneratedFile(output, "generated", true)).rejects.toThrow(/regular file/);
    expect(await readFile(target, "utf8")).toBe("host source");
  });
});

describe("trusted config import", () => {
  const stripe = JSON.stringify(new URL("../../stripe/src/index.ts", import.meta.url).href);
  const configuration = `{ plans: [], plugins: [stripe({
    apiKey: "sk_test_generation", signingSecret: "whsec_generation"
  })] }`;

  it.each(["billingOptions", "billing", "default"])(
    "loads a %s configuration without requiring storage or generated host artifacts",
    async (name) => {
      const output = join(await createHostDirectory(["synza", "jazz-tools"]), "billingSchemas.ts");
      const config = join(output, "..", "billingOptions.ts");
      await writeFile(
        config,
        `
      import { stripe } from ${stripe};
      import { plan } from "synza";
      import type { SynzaConfig } from "synza";
      import { schema as s } from "jazz-tools";
      await Promise.resolve();
      export ${name === "default" ? "default" : `const ${name} =`} {
        ...${configuration}, plans: [plan({ id: "free", includes: [] })],
        plugins: [...${configuration}.plugins, {
          id: "extension", tables: { extension_state: s.table({ label: s.string() }) }
        }]
      } satisfies SynzaConfig;
    `,
      );
      await expect(generate({ config, output, yes: false })).resolves.toBe("written");
      const source = await readFile(output, "utf8");
      expect(source).toContain('from "jazz-tools"');
      expect(source).toContain("s.table(");
      expect(source).toContain("extension_state: s.table(");
      expect(source).not.toMatch(/from ["'](?:synza|@synza\/stripe)/);
    },
  );

  it.each([
    ['throw new Error("private host import failure");', /Cannot load configuration/],
    ["export const billingOptions = {};", /Config must export/],
    ["export default {};", /Config must export/],
    [
      `import { stripe } from ${stripe}; export default { ...${configuration}, plans: null };`,
      /Plans must be an array/,
    ],
    [
      `import { stripe } from ${stripe};
       export const billingOptions = { ...${configuration}, plans: [{ id: "forged", includes: [] }] };`,
      /Invalid billing catalog/,
    ],
    [
      `import { stripe } from ${stripe};
       import { plan } from "synza";
       const free = plan({ id: "free", includes: [] });
       export const billingOptions = { ...${configuration}, plans: [free, free] };`,
      /Invalid billing catalog/,
    ],
    [
      `import { stripe } from ${stripe}; export const billingOptions = {};
       export const billing = ${configuration}; export default ${configuration};`,
      /Config must export/,
    ],
    [
      `import { stripe } from ${stripe}; export const billing = {}; export default ${configuration};`,
      /Config must export/,
    ],
  ])(
    "preserves output on configuration failure",
    async (source, error) => {
      const output = join(await createHostDirectory(["synza"]), "billingSchemas.ts");
      const config = join(output, "..", "billingOptions.ts");
      await writeFile(output, "host edits");
      await writeFile(config, source);
      await expect(generate({ config, output, yes: true })).rejects.toThrow(error);
      expect(await readFile(output, "utf8")).toBe("host edits");
      expect(await readdir(join(output, ".."))).toEqual([
        "billingOptions.ts",
        "billingSchemas.ts",
        "node_modules",
      ]);
    },
    20_000,
  );

  it("reads shared options without importing or modifying the server instance module", async () => {
    const output = join(await createHostDirectory(["synza"]), "billingSchemas.ts");
    const config = join(output, "..", "billingOptions.ts");
    const server = join(output, "..", "billing.ts");
    const serverSource = `throw new Error("Runtime startup is not generation input");`;
    await writeFile(server, serverSource);
    await writeFile(
      config,
      `
      import { stripe } from ${stripe};
      export const billingOptions = ${configuration};
    `,
    );
    await expect(generate({ config, output, yes: false })).resolves.toBe("written");
    expect(await readFile(server, "utf8")).toBe(serverSource);
  });

  it("preserves output when shared options are missing instead of loading the server", async () => {
    const directory = await createHostDirectory();
    const config = join(directory, "billingOptions.ts");
    const output = join(directory, "billingSchemas.ts");
    const server = join(directory, "billing.ts");
    const marker = join(directory, "runtime-started.txt");
    const serverSource = `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "started");
      throw new Error("Do not load the server");
    `;
    await writeFile(server, serverSource);
    await writeFile(output, "host edits");
    await expect(generate({ config, output, yes: true })).rejects.toThrow(
      /Cannot load configuration/,
    );
    expect(await readFile(output, "utf8")).toBe("host edits");
    expect(await readFile(server, "utf8")).toBe(serverSource);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(directory)).sort()).toEqual(["billing.ts", "billingSchemas.ts"]);
  });

  it("preserves output when a plugin declaration cannot be generated", async () => {
    const output = join(await createHostDirectory(["synza", "jazz-tools"]), "billingSchemas.ts");
    const config = join(output, "..", "billingOptions.ts");
    await writeFile(output, "host edits");
    await writeFile(
      config,
      `
      import { stripe } from ${stripe};
      import { schema as s } from "jazz-tools";
      export const billingOptions = {
        ...${configuration},
        plugins: [...${configuration}.plugins, {
          id: "extension", tables: { extension: s.table({ value: s.array(s.string()) }) }
        }]
      };
    `,
    );
    await expect(generate({ config, output, yes: true })).rejects.toThrow(
      /unsupported billing definition: extension.value/,
    );
    expect(await readFile(output, "utf8")).toBe("host edits");
    expect(await readdir(join(output, ".."))).toEqual([
      "billingOptions.ts",
      "billingSchemas.ts",
      "node_modules",
    ]);
  });

  it("reads changed configuration on repeated generation", async () => {
    const output = join(await createHostDirectory(["synza"]), "billingSchemas.ts");
    const config = join(output, "..", "billingOptions.ts");
    await writeFile(
      config,
      `import { stripe } from ${stripe}; export const billingOptions = ${configuration};`,
    );
    await generate({ config, output, yes: false });
    const before = await readFile(output, "utf8");
    await writeFile(config, "export const billingOptions = { plans: [], plugins: [] };");
    await expect(generate({ config, output, yes: true })).rejects.toThrow(/payment-provider/);
    expect(await readFile(output, "utf8")).toBe(before);
  });

  it("refuses to replace the input config", async () => {
    const output = join(await createHostDirectory(), "billingSchemas.ts");
    await writeFile(output, "host code");
    await expect(generate({ config: output, output, yes: true })).rejects.toThrow(/different/);
    expect(await readFile(output, "utf8")).toBe("host code");
  });

  it("refuses an output that is also the config through a symlink", async () => {
    const output = join(await createHostDirectory(), "billingSchemas.ts");
    const config = join(output, "..", "billingOptions.ts");
    const source = `import { stripe } from ${stripe}; export const billingOptions = ${configuration};`;
    await writeFile(output, source);
    await symlink(output, config);
    await expect(generate({ config, output, yes: true })).rejects.toThrow(/different/);
    expect(await readFile(config, "utf8")).toBe(source);
    expect(await readFile(output, "utf8")).toBe(source);
  });
});
