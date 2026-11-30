import { schema as s } from "jazz-tools";

import { stripePermissions, stripeTables } from "@synza/stripe/schema";
import { billingPermissions, billingTables } from "synza/jazz";

export const schema = s.defineSchema({ ...billingTables, ...stripeTables });
export const permissions = schema.definePermissions({
  ...billingPermissions,
  ...stripePermissions,
});
