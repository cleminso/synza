import { schema as s } from "jazz-tools";
import { billingPermissions } from "../../../../synza/src/jazz/billing.permissions.ts";
import { billingTables } from "../../../../synza/src/jazz/billing.schema.ts";
import { stripePermissions } from "../stripe.permissions.ts";
import { stripeTables } from "../stripe.schema.ts";

export const schema = s.defineSchema({ ...billingTables, ...stripeTables });
export const permissions = schema.definePermissions({
  ...billingPermissions,
  ...stripePermissions,
});
