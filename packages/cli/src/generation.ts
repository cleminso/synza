import { randomUUID } from "node:crypto";
import { link, lstat, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { Effect } from "effect";
import type { schema as s } from "jazz-tools";

import type { BillingDefinitions } from "synza/plugin";

import { GenerationError, loadConfiguration } from "./configuration.ts";

export { GenerationError } from "./configuration.ts";

function isMissing(cause: unknown) {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

function generationFailure(cause: unknown): GenerationError {
  return cause instanceof GenerationError
    ? cause
    : new GenerationError(cause instanceof Error ? cause.message : "Generation failed.", {
        cause,
      });
}

async function existingOutput(output: string): Promise<Buffer | undefined> {
  try {
    const status = await lstat(output);
    if (!status.isFile()) throw new GenerationError(`Output must be a regular file: ${output}`);
    return await readFile(output);
  } catch (cause) {
    if (isMissing(cause)) return undefined;
    throw cause;
  }
}

// @lat: [[storage#Resource ownership and Effect bridges]]
export const writeGeneratedFile = Effect.fn("synza.writeGeneratedFile")(function* (
  output: string,
  source: string,
  yes: boolean,
) {
  const bytes = Buffer.from(source);
  const existing = yield* Effect.tryPromise({
    try: () => existingOutput(output),
    catch: generationFailure,
  });
  if (existing?.equals(bytes)) return "unchanged" as const;
  if (existing && !yes) {
    return yield* Effect.fail(
      new GenerationError(`Output differs: ${output}. Use --yes to replace it.`),
    );
  }
  const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.tmp`);
  const file = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => open(temporary, "wx"), catch: generationFailure }),
    // Register both releases with acquisition; interruption must not strand the temporary file.
    (handle) =>
      Effect.promise(() => handle.close()).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            try {
              await unlink(temporary);
            } catch (cause) {
              if (!isMissing(cause)) throw cause;
            }
          }),
        ),
      ),
  );
  yield* Effect.tryPromise({
    try: async () => {
      await file.writeFile(bytes);
      await file.close();
      if (yes) {
        await rename(temporary, output);
      } else {
        // Hard-link publication cannot replace a file created after the existence check.
        await link(temporary, output);
      }
    },
    catch: generationFailure,
  });
  return "written" as const;
}, Effect.scoped);

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
export const generate = Effect.fn("synza.generate")(function* (options: {
  readonly config: string;
  readonly output: string;
  readonly yes: boolean;
}) {
  const config = resolve(options.config);
  const output = resolve(options.output);
  if (config === output) {
    return yield* Effect.fail(new GenerationError("Config and output paths must be different."));
  }
  yield* Effect.tryPromise({
    try: async () => {
      try {
        const inputIdentity = await stat(config);
        const outputIdentity = await stat(output);
        if (inputIdentity.dev === outputIdentity.dev && inputIdentity.ino === outputIdentity.ino) {
          throw new GenerationError("Config and output paths must be different.");
        }
      } catch (cause) {
        if (!isMissing(cause)) throw cause;
      }
    },
    catch: generationFailure,
  });
  const { definition } = yield* loadConfiguration(config);
  const source = yield* Effect.try({
    try: () => renderBillingSchemas(definition.tables),
    catch: generationFailure,
  });
  return yield* writeGeneratedFile(output, source, options.yes);
});

function unsupported(location: string): never {
  throw new GenerationError(`Cannot generate unsupported billing definition: ${location}.`);
}

function propertyKey(key: string): string {
  if (key === "__proto__") return '["__proto__"]';
  return /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(key) ? key : JSON.stringify(key);
}

function literal(
  value: unknown,
  location: string,
  ancestors = new Set<object>(),
  indentation = 6,
): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    return Object.is(value, -0) ? "-0" : String(value);
  }
  if (typeof value !== "object" || ancestors.has(value)) return unsupported(location);
  ancestors.add(value);
  try {
    const indent = " ".repeat(indentation);
    const childIndent = " ".repeat(indentation + 2);
    if (Array.isArray(value)) {
      const multiline = value.some((entry) => entry !== null && typeof entry === "object");
      const entries = Array.from(value, (entry) =>
        literal(entry, location, ancestors, multiline ? indentation + 2 : indentation),
      );
      if (!multiline) return `[${entries.join(", ")}]`;
      return `[\n${entries.map((entry) => `${childIndent}${entry},`).join("\n")}\n${indent}]`;
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      return unsupported(location);
    }
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    return `{\n${entries
      .map(
        ([key, entry]) =>
          `${childIndent}${propertyKey(key)}: ${literal(entry, location, ancestors, indentation + 2)},`,
      )
      .join("\n")}\n${indent}}`;
  } finally {
    ancestors.delete(value);
  }
}

function columnSource(builder: s.Table["columns"][string], name: string, location: string): string {
  if (!("_build" in builder) || builder._transform || builder._allowExternalProvenanceName) {
    return unsupported(location);
  }
  const column = builder._build(name);
  const type = column.sqlType;
  const scalars = {
    TEXT: "string",
    BOOLEAN: "boolean",
    INTEGER: "int",
    BIGINT: "bigint",
    REAL: "float",
    TIMESTAMP: "timestamp",
    UUID: "uuid",
    BYTEA: "bytes",
  } as const;
  let source: string;
  if (typeof type === "string") {
    if (!Object.hasOwn(scalars, type)) return unsupported(location);
    source = `s.${scalars[type]}()`;
  } else if (type.kind === "ENUM" && type.variants && !type.cases) {
    source = `s.enum(${type.variants.map((value) => literal(value, location)).join(", ")})`;
  } else if (type.kind === "JSON") {
    source = type.schema === undefined ? "s.json()" : `s.json(${literal(type.schema, location)})`;
  } else if (type.kind === "ARRAY" && type.element === "TEXT") {
    source = "s.array(s.string())";
  } else {
    return unsupported(location);
  }
  if (column.mergeStrategy !== undefined) return unsupported(location);
  if (column.nullable) source += ".optional()";
  if (Object.hasOwn(column, "default")) source += `.default(${literal(column.default, location)})`;
  if (column.references !== undefined)
    source += `.references(${literal(column.references, location)})`;
  return source;
}

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
// Emit stored declarations only. Executable transforms cannot be copied into host source.
export function renderBillingSchemas(tables: BillingDefinitions): string {
  const blocks = Object.entries(tables).map(([name, table]) => {
    const columns = Object.entries(table.columns).map(
      ([key, builder]) =>
        `      ${propertyKey(key)}: ${columnSource(builder, key, `${name}.${key}`)},`,
    );
    const relations = Object.entries(table.relations).map(([key, relation]) => {
      const args =
        relation.kind === "forward"
          ? `s.rel(${literal(relation.table, name)}, ${literal(relation.column, name)})`
          : relation.kind === "reverse"
            ? `s.reverse(${literal(relation.table, name)}, ${literal(relation.relation, name)})`
            : unsupported(`${name}.${key}`);
      return `      ${propertyKey(key)}: ${args},`;
    });
    let suffix = "";
    if (table.indexedColumns !== undefined)
      suffix += `.indexOnly(${literal(table.indexedColumns, name)})`;
    for (const index of table.compositeIndexes ?? [])
      suffix += `.compositeIndex(${literal(index, name)})`;
    if (table.branchColumns !== undefined)
      suffix += `.branchBy(${literal(table.branchColumns, name)})`;
    if (table.historyRetention !== undefined)
      suffix += `.history(${literal(table.historyRetention, name)})`;
    return [
      `  ${propertyKey(name)}: s.table(`,
      ...(columns.length > 0 ? ["    {", ...columns, "    },"] : ["    {},"]),
      ...(relations.length > 0 ? ["    {", ...relations, "    },"] : ["    {},"]),
      `  )${suffix},`,
    ].join("\n");
  });
  return [
    "// Generated by Synza. Do not edit this file. Regenerate it through Synza tooling.",
    "// Package upgrades can change these definitions. Review whole-app migrations.",
    "// Preserve these billing permission denials when composing application permissions.",
    'import { schema as s } from "jazz-tools";',
    "",
    "export const tables = {",
    ...blocks,
    "};",
    "",
    "export const permissions = {",
    ...Object.keys(tables).map(
      (name) =>
        `  ${propertyKey(name)}: { read: false, insert: false, update: false, delete: false },`,
    ),
    "} as const;",
    "",
  ].join("\n");
}
