import { schema as s } from "jazz-tools";

import { tables, permissions as rules } from "#jazz/schema.ts";

export const schema = s.defineSchema(tables);
export const permissions = schema.definePermissions(rules);
