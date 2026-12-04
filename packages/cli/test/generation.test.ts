import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { schema as s } from "jazz-tools";
import { createJiti } from "jiti";
import { afterEach, describe, expect, it } from "vitest";

import { generate, renderBillingSchemas, writeGeneratedFile } from "../src/generation.ts";

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "synza-cli-"));
  directories.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

describe("host-managed generation", () => {
  it("writes, preserves identical output, and requires consent for replacement", async () => {
    const path = await directory();
    const output = join(path, "billing.ts");
    expect(await Effect.runPromise(writeGeneratedFile(output, "first", false))).toBe("written");
    expect(await Effect.runPromise(writeGeneratedFile(output, "first", false))).toBe("unchanged");
    await expect(Effect.runPromise(writeGeneratedFile(output, "second", false))).rejects.toThrow(
      "Use --yes",
    );
    expect(await readFile(output, "utf8")).toBe("first");
    expect(await Effect.runPromise(writeGeneratedFile(output, "second", true))).toBe("written");
    expect(await readFile(output, "utf8")).toBe("second");
    expect(await readdir(path)).toEqual(["billing.ts"]);
  });

  it("rejects a symlink even with replacement consent", async () => {
    const path = await directory();
    const original = join(path, "original.ts");
    const output = join(path, "billing.ts");
    await writeFile(original, "keep");
    await symlink(original, output);
    await expect(Effect.runPromise(writeGeneratedFile(output, "replace", true))).rejects.toThrow(
      "regular file",
    );
    expect(await readFile(original, "utf8")).toBe("keep");
  });

  it("rejects config/output aliases before loading configuration", async () => {
    const path = await directory();
    const config = join(path, "options.ts");
    const output = join(path, "billing.ts");
    await writeFile(config, "keep");
    await symlink(config, output);
    await expect(Effect.runPromise(generate({ config, output, yes: true }))).rejects.toThrow(
      "must be different",
    );
    expect(await readFile(config, "utf8")).toBe("keep");
  });

  it("renders only schema builders, exact stored definitions, and deny permissions", async () => {
    const tables = {
      entries: s
        .table(
          {
            value: s.bigint().default(12n),
            label: s.string().optional(),
            state: s.enum("open", "closed").default("open"),
            tags: s.array(s.string()),
            payload: s.json().default({ enabled: true }),
            parent: s.uuid().optional().references("entries"),
          },
          { owner: s.rel("entries", "parent") },
        )
        .indexOnly(["label"])
        .compositeIndex(["state", "label"])
        .branchBy(["state"]),
    };
    const source = renderBillingSchemas(tables);
    expect(source).toContain('import { schema as s } from "jazz-tools";');
    expect(source).toContain("value: s.bigint().default(12n)");
    expect(source).toContain("label: s.string().optional()");
    expect(source).toContain('state: s.enum("open", "closed").default("open")');
    expect(source).toContain("tags: s.array(s.string())");
    expect(source).toContain(
      "entries: { read: false, insert: false, update: false, delete: false }",
    );
    expect(source).not.toContain("createSynza");
    expect(renderBillingSchemas(tables)).toBe(source);
    const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
    const generated = (await jiti.evalModule(source, {
      filename: join(import.meta.dirname, "generated.ts"),
      async: true,
    })) as { tables: typeof tables; permissions: Record<string, unknown> };
    for (const [name, column] of Object.entries(tables.entries.columns)) {
      expect(
        generated.tables.entries.columns[name as keyof typeof tables.entries.columns]._build(name),
      ).toEqual(column._build(name));
    }
    expect(generated.tables.entries.relations).toEqual(tables.entries.relations);
    expect(generated.tables.entries.indexedColumns).toEqual(tables.entries.indexedColumns);
    expect(generated.tables.entries.compositeIndexes).toEqual(tables.entries.compositeIndexes);
    expect(generated.tables.entries.branchColumns).toEqual(tables.entries.branchColumns);
    expect(generated.permissions).toEqual({
      entries: { read: false, insert: false, update: false, delete: false },
    });
  });

  it("rejects unsupported arrays before replacing existing output", () => {
    expect(() => renderBillingSchemas({ entries: s.table({ values: s.array(s.int()) }) })).toThrow(
      "entries.values",
    );
  });
});
