import { isDeepStrictEqual } from "node:util";

import type { ColumnDescriptor, ColumnType, schema as s } from "jazz-tools";

import { SynzaError } from "#errors/synzaError.ts";
import type { BillingApp, BillingDefinitions } from "#setup/synza.plugin.ts";

const incompatible = (location: string) =>
  new SynzaError({
    code: "INVALID_INPUT",
    message: `Incompatible billing definition: ${location}.`,
  });

// @lat: [[setup#Integration configuration and lifecycle#Storage and platform configuration]]
// Inspect the supplied generated app, not live dev introspection or whole-host equality.
export function validateBillingCompatibility(
  app: BillingApp,
  definitions: BillingDefinitions,
): void {
  for (const [tableName, definition] of Object.entries(definitions)) {
    const table = app.wasmSchema[tableName];
    const handle: unknown = Reflect.get(app, tableName);
    if (
      !table ||
      typeof handle !== "object" ||
      handle === null ||
      !("where" in handle) ||
      typeof handle.where !== "function" ||
      !("include" in handle) ||
      typeof handle.include !== "function"
    ) {
      throw incompatible(tableName);
    }
    // Stored types alone do not describe the values a native handle encodes and returns.
    const transforms: unknown = Reflect.get(handle, "_columnTransforms");
    for (const [columnName, builder] of Object.entries(definition.columns)) {
      const location = `${tableName}.${columnName}`;
      if (!("_build" in builder) || builder._transform) throw incompatible(location);
      if (
        typeof transforms === "object" &&
        transforms !== null &&
        Object.hasOwn(transforms, columnName)
      ) {
        throw incompatible(location);
      }
      const expected = builder._build(columnName);
      const actual = table.columns.find((column) => column.name === columnName);
      const forward = Object.values(definition.relations).find(
        (relation) => relation.kind === "forward" && relation.column === columnName,
      );
      const reference = forward?.kind === "forward" ? forward.table : expected.references;
      if (
        !actual ||
        !isDeepStrictEqual(actual.column_type, nativeType(expected.sqlType)) ||
        actual.nullable !== expected.nullable ||
        actual.sparse === true ||
        actual.references !== reference ||
        actual.merge_strategy !== nativeMerge(expected.mergeStrategy) ||
        !isDeepStrictEqual(readDefault(actual), expected.default)
      ) {
        throw incompatible(location);
      }
    }
    // Extra host-owned columns are safe only when native inserts may omit them.
    for (const column of table.columns) {
      if (
        !Object.hasOwn(definition.columns, column.name) &&
        !column.nullable &&
        column.default === undefined
      ) {
        throw incompatible(`${tableName}.${column.name}`);
      }
    }
    for (const [name, relation] of Object.entries(definition.relations)) {
      if (!isDeepStrictEqual(table.relations?.[name], relation)) {
        throw incompatible(`${tableName}.${name}`);
      }
    }
    const indexed = table.indexed_columns ?? table.columns.map((column) => column.name);
    for (const name of definition.indexedColumns ?? Object.keys(definition.columns)) {
      if (!indexed.includes(name)) throw incompatible(`${tableName} index ${name}`);
    }
    for (const columns of definition.compositeIndexes ?? []) {
      if (!(table.composite_indexes ?? []).some((actual) => isDeepStrictEqual(actual, columns))) {
        throw incompatible(`${tableName} composite index ${columns.join(",")}`);
      }
    }
    if (
      !isDeepStrictEqual(table.branchBy ?? [], definition.branchColumns ?? []) ||
      table.history !== definition.historyRetention
    ) {
      throw incompatible(`${tableName} retention or branching`);
    }
  }
}

function nativeType(type: s.SqlType): ColumnType {
  if (typeof type !== "string") {
    if (type.kind === "ENUM" && type.variants)
      return { type: "Enum", variants: [...type.variants] };
    if (type.kind === "JSON")
      return { type: "Json", ...(type.schema ? { schema: type.schema } : {}) };
    if (type.kind === "ARRAY") return { type: "Array", element: nativeType(type.element) };
    throw incompatible("unsupported billing column type");
  }
  switch (type) {
    case "TEXT":
      return { type: "Text" };
    case "INTEGER":
      return { type: "Integer" };
    case "BIGINT":
      return { type: "BigInt" };
    case "REAL":
      return { type: "Double" };
    case "BOOLEAN":
      return { type: "Boolean" };
    case "TIMESTAMP":
      return { type: "Timestamp" };
    case "UUID":
      return { type: "Uuid" };
    case "BYTEA":
      return { type: "Bytea" };
  }
}

function nativeMerge(strategy: string | undefined): ColumnDescriptor["merge_strategy"] {
  switch (strategy) {
    case undefined:
    case "lww":
      return undefined;
    case "counter":
      return "Counter";
    case "g-set":
      return "GSet";
    case "text":
      return "Text";
    case "markdown":
      return "Markdown";
    case "html":
      return "Html";
    default:
      throw incompatible("unsupported billing merge strategy");
  }
}

function readDefault(column: ColumnDescriptor): unknown {
  const value = column.default;
  if (value === undefined) return undefined;
  switch (value.type) {
    case "Null":
      return null;
    case "BigInt":
      return BigInt(value.value);
    case "Text":
      if (column.column_type.type === "Json") {
        const parsed: unknown = JSON.parse(value.value);
        return parsed;
      }
      return value.value;
    case "Integer":
    case "Double":
    case "Boolean":
      return value.value;
    case "Array":
      if (column.column_type.type !== "Array" || column.column_type.element.type !== "Text")
        throw incompatible(`${column.name} default`);
      return value.value.map((element) => {
        if (element.type !== "Text" || typeof element.value !== "string")
          throw incompatible(`${column.name} default`);
        return element.value;
      });
    default:
      throw incompatible(`${column.name} default`);
  }
}
