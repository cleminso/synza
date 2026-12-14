import { schema as s } from "jazz-tools";

import { billingPermissions } from "#jazz/billing.permissions.ts";
import { billingTables } from "#jazz/billing.schema.ts";

// Core types and Memory tests only. Runtime operations use the prepared app's handles.
export const schema = s.defineSchema(billingTables);
export const permissions = schema.definePermissions(billingPermissions);
