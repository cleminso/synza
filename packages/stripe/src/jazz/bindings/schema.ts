import { schema as s } from "jazz-tools";

import { billingPermissions, billingTables } from "synza/jazz";

import { stripePermissions } from "#jazz/stripe.permissions.ts";
import { stripeTables } from "#jazz/stripe.schema.ts";

export const schema = s.defineSchema({ ...billingTables, ...stripeTables });
export const permissions = schema.definePermissions({
  ...billingPermissions,
  ...stripePermissions,
});
