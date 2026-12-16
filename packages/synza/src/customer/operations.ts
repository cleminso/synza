/* Coordinate accepted Customer changes, notifications and provider synchronization. */
import { Data, Effect } from "effect";

import type { CustomerProvider } from "#provider.ts";
import type { BillingContext } from "#setup/context.ts";

import { deleteCustomer as remove } from "./delete.ts";
import { getCustomer as get, listCustomers as list } from "./read.ts";
import { acceptCustomer, decodeUpsert } from "./save.ts";
import type { CustomerInput } from "./save.ts";

// @lat: [[webhook#When handlers run]]
export const upsertCustomer = Effect.fn("upsertCustomer")(function* (
  ctx: Pick<BillingContext, "db" | "tables" | "plans" | "currency" | "notify"> & {
    readonly provider: { readonly customer: CustomerProvider };
  },
  input: CustomerInput,
) {
  const { upsertProviderCustomer, ...profile } = yield* decodeUpsert(input);
  const { customer, defaults } = yield* acceptCustomer(
    ctx.db,
    ctx.tables,
    ctx.plans,
    ctx.currency,
    profile,
  );
  if (defaults.length && ctx.notify) yield* ctx.notify(customer.id);
  if (upsertProviderCustomer) yield* ctx.provider.customer.sync(customer);
  const summary = yield* get(
    ctx.db,
    ctx.tables,
    { id: customer.customerId },
    ctx.provider.customer.observations,
    customer.id,
  );
  if (!summary) return yield* new ChangedCustomer();
  return summary;
});

export const getCustomer = (ctx: BillingContext, input: { readonly id: string }) =>
  get(ctx.db, ctx.tables, input, ctx.provider.customer.observations);

export interface CustomerQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly planIds?: readonly string[];
}
export const listCustomers = (ctx: BillingContext, input: CustomerQuery = {}) =>
  list(ctx.db, ctx.tables, input, ctx.provider.customer.observations);

export const deleteCustomer = (ctx: BillingContext, input: { readonly id: string }) =>
  remove(ctx.db, ctx.tables, input, ctx.provider.customer.prepareDelete);

class ChangedCustomer extends Data.TaggedError("ChangedCustomer") {}
