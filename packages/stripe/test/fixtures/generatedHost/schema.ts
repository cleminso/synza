import { schema as s } from "jazz-tools";
import { billingPermissions, billingTables } from "synza/schema";
import { stripePermissions, stripeTables } from "@synza/stripe/schema";

export const schema = s.defineSchema({ ...billingTables, ...stripeTables });
export const permissions = schema.definePermissions({
  ...billingPermissions,
  ...stripePermissions,
});
