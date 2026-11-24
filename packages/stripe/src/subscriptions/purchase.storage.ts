import type { QueryBuilder, TableProxy } from "jazz-tools";
import type Stripe from "stripe";
import type { CustomerTables } from "synza/effect";
import { Predicate } from "effect";
import { billingStorageErrorCode, CustomerError, PurchaseError, SynzaError } from "synza/effect";

export type PurchaseOperation = {
  id: string;
  customerId: string;
  planVersionId: string;
  requestKey: string | null;
  requestedTransition: "selectPlan" | "resume";
  capturedIntent: unknown;
  outcome: "unresolved" | "scheduled" | "accepted" | "confirmedFailure" | "terminalUnpaid";
  outcomeReason: string | null;
  sourceAssignmentId: string | null;
  resultAssignmentId: string | null;
  subscriptionId: string | null;
  sourceSubscriptionId: string | null;
  checkoutSessionId: string | null;
  subscriptionScheduleId: string | null;
  cancelAtPeriodEnd: boolean | null;
  retainedRequests: unknown;
  appliedTerms: unknown;
  updatedAt: Date;
  recordedAt: Date;
};

type OperationInsert = {
  customerId: string;
  planVersionId: string;
  requestKey?: string | null;
  requestedTransition: PurchaseOperation["requestedTransition"];
  capturedIntent?: unknown;
  appliedTerms?: unknown;
  status?: Stripe.Subscription.Status | null;
  cancelAtPeriodEnd?: boolean | null;
  subscriptionScheduleId?: string | null;
  itemPeriods?: unknown;
  syncedAt?: Date | null;
  outcome: PurchaseOperation["outcome"];
  sourceAssignmentId?: string | null;
  resultAssignmentId?: string | null;
  outcomeRecordedAt?: Date | null;
  outcomeReason?: string | null;
  checkoutSessionId?: string | null;
  subscriptionId?: string | null;
  sourceSubscriptionId?: string | null;
  retainedRequests?: unknown;
  recordedAt: Date;
  updatedAt: Date;
};

export type PurchaseAssignment = {
  id: string;
  planVersionId: string;
  sourceAssignmentId: string | null;
  phase: "assigned" | "scheduled" | "ended";
  effectiveAt: Date | null;
  endedAt: Date | null;
  activationAcceptedAt: Date | null;
  activationSequence: bigint | null;
  endSequence: bigint | null;
};

type Mapping = {
  id: string;
  planVersionId: string;
  stripeProductId: string | null;
  stripePriceId: string | null;
  mappingVerifiedAt: Date | null;
  publicationScope: string | null;
};

export type PurchaseTables = Pick<CustomerTables, "synza_customers" | "synza_products"> & {
  synza_subscriptions: TableProxy<PurchaseAssignment, unknown> & {
    where(filter: { customerId: string }): QueryBuilder<PurchaseAssignment>;
  };
  synza_stripe_subscription: TableProxy<PurchaseOperation, OperationInsert> & {
    where(
      filter: { id: string } | { customerId: string } | { customerId: string; requestKey: string },
    ): QueryBuilder<PurchaseOperation>;
  };
  synza_stripe_product: TableProxy<Mapping, unknown> & {
    where(filter: { planVersionId: string }): QueryBuilder<Mapping>;
  };
};

export function publicPurchaseError(error: unknown): SynzaError {
  if (error instanceof SynzaError) return error;
  if (error instanceof PurchaseError || error instanceof CustomerError)
    return new SynzaError(error);
  if (typeof error === "object" && Predicate.hasProperty(error, "_tag")) {
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm the subscription change.",
    });
  }
  return new SynzaError({ code: "INTERNAL_ERROR", message: "The subscription operation failed." });
}
