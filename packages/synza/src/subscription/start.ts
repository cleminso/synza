/* Bind a paid Start to its original agreement before creating or inspecting payment. */
import { Data, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import { findPriceMapping } from "#catalog/mappings.ts";
import type { ReadMappings } from "#catalog/mappings.ts";
import { isPriceList } from "#catalog/prices.ts";
import type { BillingCycle } from "#catalog/prices.ts";
import type {
  app,
  SynzaCustomer,
  SynzaPlanVersion,
  SynzaSubscription,
} from "#jazz/bindings/jazz.generated.ts";
import type { CustomerAssociation } from "#setup/provider.ts";

import type { InteractionInvoice, SubscribeResult } from "./contracts.ts";

export interface StartTerms extends BillingCycle {
  readonly selectionId: string;
  readonly customerId: string;
  readonly sourceAssignmentId: string | null;
  readonly planVersionId: string;
  readonly priceId: string;
  readonly currency: string;
}

export type PaidSelection = SynzaSubscription & {
  planVersion: Pick<
    SynzaPlanVersion,
    "id" | "planId" | "prices" | "priceCurrency" | "groupId"
  > | null;
};

export function matches(row: PaidSelection, terms: StartTerms) {
  return (
    row.customerId === terms.customerId &&
    row.planVersionId === terms.planVersionId &&
    row.billingInterval === terms.interval &&
    row.billingIntervalCount === terms.intervalCount &&
    row.planVersion?.priceCurrency === terms.currency &&
    row.sourceAssignmentId === terms.sourceAssignmentId
  );
}

export type StartState<A> =
  | { status: "active" | "closed" | "payment_required" }
  | { status: "pending"; reason?: Extract<SubscribeResult, { status: "pending" }>["reason"] }
  | { status: "checkout"; url: string; destinations: CheckoutDestinations }
  | { status: "invoice"; url: string; invoice?: InteractionInvoice | undefined }
  | { status: "authentication"; action: A };

export interface StartEvidence<A, E> {
  readonly terms: StartTerms;
  readonly state: StartState<A>;
  readonly record: (tx: JazzTransaction, accepted: boolean) => Effect.Effect<void, E>;
}

export interface StartRoute extends CustomerAssociation {
  readonly route: "direct" | "checkout";
}

type Payment<A, E> = { readonly payment: Effect.Effect<StartEvidence<A, E>, E> };
export interface StartProvider<A, E> {
  readonly route: (
    tx: JazzTransaction,
    customer: SynzaCustomer,
    forceCheckout: boolean,
  ) => Effect.Effect<StartRoute | { resolve: Effect.Effect<StartRoute, E> }, E>;
  /** Bind the provider in tx. Only the confirmed creator runs the returned payment. */
  readonly reserve: (
    tx: JazzTransaction,
    terms: StartTerms,
    route: StartRoute,
    destinations: CheckoutDestinations | undefined,
  ) => Effect.Effect<Payment<A, E>, E>;
  /** Read the original links in tx. The returned payment can only inspect. */
  readonly inspect: (tx: JazzTransaction, terms: StartTerms) => Effect.Effect<Payment<A, E>, E>;
}

type StartTables = Pick<typeof app, "synza_subscription">;

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const readStartTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StartTables,
  selectionId: string,
  mappings: ReadMappings,
) {
  const row = Option.getOrUndefined(
    yield* tx.one(
      tables.synza_subscription.where({ id: selectionId }).include({ planVersion: true }),
    ),
  );
  if (!row) return yield* new InvalidSubscription({ subscriptionId: selectionId });
  return yield* originalTerms(tx, row, mappings);
});

export const originalTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  row: SynzaSubscription & {
    planVersion: Pick<SynzaPlanVersion, "prices" | "priceCurrency"> | null;
  },
  mappings: ReadMappings,
) {
  const {
    billingInterval: interval,
    billingIntervalCount: intervalCount,
    planVersion,
    planVersionId,
  } = row;
  if (
    !interval ||
    !intervalCount ||
    !planVersion?.priceCurrency ||
    !isPriceList(planVersion.prices)
  )
    return yield* new InvalidSubscription({ subscriptionId: row.id });
  const price = yield* findPriceMapping(
    tx,
    planVersionId,
    planVersion.prices,
    { interval, intervalCount },
    mappings,
  );
  if (Option.isNone(price)) return yield* new InvalidSubscription({ subscriptionId: row.id });
  return {
    selectionId: row.id,
    customerId: row.customerId,
    sourceAssignmentId: row.sourceAssignmentId,
    planVersionId,
    interval,
    intervalCount,
    currency: planVersion.priceCurrency,
    priceId: price.value.priceId,
  } satisfies StartTerms;
});

class InvalidSubscription extends Data.TaggedError("InvalidSubscription")<{
  subscriptionId: string;
}> {}
export class SubscriptionConflict extends Data.TaggedError("SubscriptionConflict")<{
  planId?: string;
  selectionId?: string;
}> {}
