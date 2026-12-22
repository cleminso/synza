/* Reserve one paid Start or continue the purchase that already owns the selection. */
import { Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import { SynzaError } from "#api/error.ts";
import { isUnpriced } from "#catalog/offers.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SynzaOptions } from "#setup/options.ts";
import type { CustomerAssociation, ReservedStart, StartRoute } from "#setup/provider.ts";

import { readSubscriber } from "./read.ts";
import type { Commitment } from "./read.ts";
import { matchesPurchase, replacementSource } from "./selection.ts";
import type { PaidTerms } from "./selection.ts";

type Purchase = {
  customer: SynzaCustomer;
  sourceId: string | null;
  target: PaidTerms;
};
type Start = Purchase & {
  association: CustomerAssociation | undefined;
  checkout: Extract<StartRoute, { route: "checkout" }> | undefined;
  forceCheckout: boolean;
};

type SelectedPurchase =
  | { kind: "reserved"; start: ReservedStart }
  | { kind: "existing"; selection: Commitment }
  | { kind: "accepted"; changed: string | undefined };

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const completePurchase = Effect.fnUntraced(function* <O extends SynzaOptions>(
  ctx: BillingContext<O>,
  selected: SelectedPurchase | (Start & { kind: "start" }),
) {
  const purchase = selected.kind === "start" ? yield* reservePaidStart(ctx, selected) : selected;
  if (purchase.kind === "accepted")
    return {
      outcome: { status: "accepted", paymentUrl: null } as const,
      changed: purchase.changed,
    };
  const provider = ctx.provider.subscription;
  if (purchase.kind === "reserved") return yield* provider.start(purchase.start);
  const { sourceAssignmentId, customerId, id, timing } = purchase.selection;
  return yield* timing && sourceAssignmentId
    ? provider.continueChange(sourceAssignmentId, customerId, id, timing)
    : provider.continueStart(id, customerId);
});

const reservePaidStart = Effect.fnUntraced(function* <O extends SynzaOptions>(
  ctx: BillingContext<O>,
  start: Start,
) {
  const { customer, association, checkout, forceCheckout } = start;
  const owner = association ?? (yield* ctx.provider.customer.associate(customer));
  const direct =
    !forceCheckout && (yield* ctx.provider.subscription.canStartDirect(owner.providerId));
  const route = direct ? ({ route: "direct" } as const) : checkout;
  if (!route) return yield* Effect.fail(new SynzaError("INVALID_INPUT"));

  return yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readSubscriber(tx, ctx.tables, customer.customerId);
      if (current.owner?.id !== customer.id) return yield* Effect.fail(new SynzaError("CONFLICT"));
      const { selections } = current;
      const same = selections.find((row) => row.planVersion.planId === start.target.version.planId);
      if (same) {
        if (
          !matchesPurchase(same, start.target, start.sourceId) ||
          same.phase === "scheduled" ||
          same.timing ||
          same.accessEndsAt ||
          selections.some((row) => row.sourceAssignmentId === same.id)
        )
          return yield* Effect.fail(new SynzaError("CONFLICT"));
        return yield* existingSelection(tx, ctx, same);
      }
      const sourceId = yield* startSource(ctx, selections, start.target);
      if (sourceId !== start.sourceId) return yield* Effect.fail(new SynzaError("CONFLICT"));
      return yield* reserve(tx, ctx, start, owner, route);
    }),
  );
});

// @lat: [[subscription#Select the current Plan]]
export const existingSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: BillingContext,
  selection: Commitment,
) {
  if (selection.phase !== "accepted") return { kind: "existing", selection } as const;
  if (
    !isUnpriced(selection.planVersion) &&
    (yield* ctx.provider.subscription.hasPendingMutation(tx, selection.id, selection.customerId))
  )
    return yield* Effect.fail(new SynzaError("CONFLICT"));
  return { kind: "accepted", changed: undefined } as const;
});

// @lat: [[stripe#Currency changes]]
export const startSource = Effect.fnUntraced(function* (
  ctx: BillingContext,
  selections: readonly Commitment[],
  target: PaidTerms,
) {
  const { groupId, priceCurrency: currency } = target.version;
  const source = yield* Effect.fromResult(replacementSource(selections, groupId));
  if (
    !currency ||
    selections.some(
      ({ planVersion }) =>
        planVersion.priceCurrency &&
        !ctx.provider.subscription.supportsCurrency(currency, planVersion.priceCurrency),
    )
  )
    return yield* Effect.fail(new SynzaError("CONFLICT"));
  return source?.id ?? null;
});

// @lat: [[subscription#New subscriptions#Plan selection]]
export const selectStart = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: BillingContext,
  purchase: Purchase,
  {
    destinations,
    forceCheckout,
  }: {
    destinations: Option.Option<CheckoutDestinations>;
    forceCheckout: boolean;
  },
) {
  const checkout = Option.isSome(destinations)
    ? ({ route: "checkout", destinations: destinations.value } as const)
    : undefined;
  if (forceCheckout && !checkout) return yield* Effect.fail(new SynzaError("INVALID_INPUT"));
  const association = Option.getOrUndefined(
    yield* ctx.provider.customer.readAssociation(tx, purchase.customer.id),
  );
  // Forced Checkout with an existing association requires no remote route lookup.
  if (association && forceCheckout && checkout)
    return yield* reserve(tx, ctx, purchase, association, checkout);
  return {
    kind: "start",
    ...purchase,
    association,
    checkout,
    forceCheckout,
  } as const;
});

// @lat: [[stripe#Remote execution and local acceptance]]
const reserve = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: BillingContext,
  { customer, sourceId, target }: Purchase,
  owner: CustomerAssociation,
  route: StartRoute,
) {
  const { id } = yield* tx.insert(ctx.tables.synza_subscription, {
    customerId: customer.id,
    sourceAssignmentId: sourceId,
    phase: "pending",
    planVersionId: target.version.id,
    billingInterval: target.interval,
    billingIntervalCount: target.intervalCount,
  });
  const start = { selectionId: id, owner, route, priceId: target.priceId };
  yield* ctx.provider.subscription.bindStart(tx, start);
  return { kind: "reserved", start } as const;
});
