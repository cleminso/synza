import { schema as s } from "jazz-tools";

import { tables as authTables, permissions as authPermissions } from "./schemaBetterAuth.ts";

export const schema = s.defineSchema(authTables);
export const permissions = schema.definePermissions(authPermissions);
