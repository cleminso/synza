/* Resolve the exact Direct selection and prevent payment links from changing owners. */
import { Array, Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { paidStartSelection } from "synza/plugin";

import { validatedMappings } from "#catalog/provider.ts";
import { customerMapping } from "#customer/provider.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { DirectLinks, DirectPermission } from "./requests.ts";

// @lat: [[stripe#Operation identity and correlation]]
export const directBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  subscriptionId: string,
) {
  const conflict = () => new DirectBindingConflict({ subscriptionId });
  const { target, terms } = yield* paidStartSelection(tx, tables, subscriptionId);
  const mapping = yield* customerMapping(tx, tables, terms.customerId);
  const { stripeCustomerId } = mapping;
  if (!stripeCustomerId || !mapping.mappingId) return yield* conflict();
  const bindings = yield* tx.all(
    tables.synza_stripe_subscription.where(
      target.phase === "accepted"
        ? { currentAssignmentId: subscriptionId }
        : { pendingSubscriptionId: subscriptionId },
    ),
  );
  const [binding] = bindings;
  if (
    bindings.length !== 1 ||
    binding.paymentRoute !== "direct" ||
    binding.stripeCustomerMappingId !== mapping.mappingId ||
    binding.stripeCheckoutSessionId ||
    binding.scheduledSubscriptionId ||
    (target.phase === "accepted" ? binding.pendingSubscriptionId : binding.currentAssignmentId)
  )
    return yield* conflict();
  const selectedPrice = yield* recurringPrice(tx, tables, terms);
  const price = yield* Effect.fromOption(selectedPrice, conflict);
  return {
    target,
    binding,
    stripeCustomerId,
    stripePriceId: price.stripePriceId,
    terms,
  };
});
export type DirectBinding = Effect.Success<ReturnType<typeof directBinding>>;
export type BindingTables = Pick<
  typeof app,
  "synza_subscription" | "synza_stripe_customer" | "synza_stripe_plan" | "synza_stripe_subscription"
>;

export interface RecurringPrice {
  readonly planVersionId: string;
  readonly interval: "month" | "year";
  readonly intervalCount: number;
}

export const recurringPrice = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_stripe_plan">,
  { planVersionId, interval, intervalCount }: RecurringPrice,
) {
  const { rows } = yield* validatedMappings(tx, tables, planVersionId);
  return Array.findFirst(
    rows,
    (row) => row.billingInterval === interval && row.billingIntervalCount === intervalCount,
  );
});

// @lat: [[stripe#Remote execution and local acceptance]]
export const saveDirectLinks = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  permission: Pick<DirectPermission, "subscriptionId" | "stripeCustomerId" | "stripePriceId">,
  links: DirectLinks,
) {
  const { subscriptionId } = permission;
  const current = yield* directBinding(tx, tables, subscriptionId);
  if (
    current.stripeCustomerId !== permission.stripeCustomerId ||
    current.stripePriceId !== permission.stripePriceId
  )
    return yield* new DirectBindingConflict({ subscriptionId });
  yield* checkLinks(tx, tables, current, links.stripeSubscriptionId, links.stripeInvoiceId);
  const { binding } = current;
  if (binding.stripeSubscriptionId && (!links.stripeInvoiceId || binding.stripeInvoiceId))
    return current;
  const patch = {
    stripeSubscriptionId: links.stripeSubscriptionId,
    stripeInvoiceId: links.stripeInvoiceId ?? binding.stripeInvoiceId,
  };
  yield* tx.update(tables.synza_stripe_subscription, binding.id, patch);
  return { ...current, binding: { ...binding, ...patch } };
});

// @lat: [[stripe#Operation identity and correlation]]
export const checkLinks = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  current: DirectBinding,
  stripeSubscriptionId: string,
  stripeInvoiceId: string | null,
) {
  const {
    binding,
    terms: { subscriptionId },
  } = current;
  const links = tables.synza_stripe_subscription;
  const subscriptions = yield* tx.all(links.where({ stripeSubscriptionId }));
  if (
    (binding.stripeSubscriptionId && binding.stripeSubscriptionId !== stripeSubscriptionId) ||
    subscriptions.some((row) => row.id !== binding.id)
  )
    return yield* new DirectBindingConflict({ subscriptionId });
  if (stripeInvoiceId) {
    const invoices = yield* tx.all(links.where({ stripeInvoiceId }));
    if (
      (binding.stripeInvoiceId && binding.stripeInvoiceId !== stripeInvoiceId) ||
      invoices.some((row) => row.id !== binding.id)
    )
      return yield* new DirectBindingConflict({ subscriptionId });
  }
});
export class DirectBindingConflict extends Data.TaggedError("DirectBindingConflict")<{
  subscriptionId: string;
}> {}
