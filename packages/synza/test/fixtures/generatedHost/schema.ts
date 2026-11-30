import { schema as s } from "jazz-tools";

import { billingPermissions, billingTables } from "synza/schema";

export const schema = s.defineSchema({ ...billingTables });
export const permissions = schema.definePermissions({ ...billingPermissions });
