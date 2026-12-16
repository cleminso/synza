/* Combine native billing and Stripe tables in one Jazz app. */
import { tables as billingTables, permissions as billingPermissions } from "synza/schema";

import { stripePermissions } from "./jazz/stripe.permissions.ts";
import { stripeTables } from "./jazz/stripe.schema.ts";

export const tables = { ...billingTables, ...stripeTables };
export const permissions = { ...billingPermissions, ...stripePermissions };
