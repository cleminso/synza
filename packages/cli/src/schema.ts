import type { schema as s } from "jazz-tools";

import type { BillingDefinitions } from "synza/plugin";

export class GenerationError extends Error {
  readonly _tag = "GenerationError";
  override readonly name = "GenerationError";
}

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
