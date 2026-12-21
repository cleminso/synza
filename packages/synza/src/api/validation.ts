/* Check JSON response fields without loading the server runtime. */
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function only(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function exact(value: Record<string, unknown>, ...keys: string[]) {
  const fields = Object.keys(value);
  return fields.length === keys.length && keys.every((key) => fields.includes(key));
}

export function nonBlank(value: unknown): value is string {
  return typeof value === "string" && /\S/.test(value);
}
