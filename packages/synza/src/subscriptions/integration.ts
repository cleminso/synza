import type { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { PlanFields } from "#catalog/versions.ts";
import type { CustomerTables, CustomerRow } from "#customers/profile.ts";

import type { SubscriptionTables } from "./assignments.ts";
import type { PurchaseInput, SubscribeResult } from "./selection.ts";

export type PurchaseIntent = Pick<PurchaseInput, "planId">;

export type PurchaseOperationFacts = {
  readonly id: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly requestKey: string;
  readonly requestedTransition: "selectPlan" | "resume";
  readonly requestedPlanId: string | null;
  readonly outcome: "unresolved" | "scheduled" | "accepted" | "closedWithoutActivation";
  readonly sourceAssignmentId: string | null;
  readonly resultAssignmentId: string | null;
  readonly admittedAt: Date;
  readonly replacementTiming: "immediate" | "periodEnd" | null;
  readonly hasBoundSource: boolean;
  readonly localOnly: boolean;
};

export type PurchaseAssignmentFacts = {
  readonly id: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly effectiveAt: Date | null;
  readonly endedAt: Date | null;
};

export type PurchaseVersion = PlanFields & { id: string };
export type PurchaseSourceFacts = {
  readonly hasBinding: boolean;
  readonly futureIntent: "none" | "present" | "unknown";
  readonly futureIntentOwnerId?: string | undefined;
};

export type SourceBillingFacts =
  | { readonly kind: "unbound" }
  | {
      readonly kind: "bound";
      readonly future:
        | { readonly kind: "absent" }
        | { readonly kind: "unknown" }
        | { readonly kind: "present"; readonly ownerId: string | undefined };
    };

// Interpret the compatibility capability once. Unknown future state stays unknown.
export function sourceBillingFacts(facts: PurchaseSourceFacts): SourceBillingFacts {
  if (!facts.hasBinding) return { kind: "unbound" };
  return {
    kind: "bound",
    future:
      facts.futureIntent === "none"
        ? { kind: "absent" }
        : facts.futureIntent === "unknown"
          ? { kind: "unknown" }
          : { kind: "present", ownerId: facts.futureIntentOwnerId },
  };
}

export type PurchaseSelection = {
  readonly kind: "selection";
  readonly customer: CustomerRow;
  readonly requestKey: string;
  readonly requestedPlanId: string;
  readonly source: PurchaseAssignmentFacts | undefined;
  readonly target: PurchaseVersion;
  readonly sourceVersion: PurchaseVersion | undefined;
  readonly samePlan: boolean;
  readonly noOp: boolean;
};

export type PurchaseDecision = {
  readonly now: Date;
  readonly outcome: "accepted" | "unresolved";
  readonly resultAssignmentId: string | null;
};

// @lat: [[provider#Dedicated integrations]]
// Transaction-local methods use the supplied acceptance transaction without provider I/O.
// Continuation runs after acceptance. Core owns occupancy and replay decisions.
export type PurchaseIntegration<E> = {
  readonly hasUnresolvedRequests: (
    tx: JazzTransaction,
    operationId: string,
  ) => Effect.Effect<boolean, E>;
  readonly readSource: PurchaseStore<E>["readSource"];
  readonly assertExecutable: (
    tx: JazzTransaction,
    selection: PurchaseSelection | PurchaseOperationFacts,
  ) => Effect.Effect<void, E>;
  readonly continuePurchase: (
    operationId: string,
    invocation: {
      readonly successUrl: string;
      readonly cancelUrl: string;
      readonly approvedReturnOrigins: readonly string[];
    },
  ) => Effect.Effect<{ readonly changed: boolean; readonly result: SubscribeResult }, E>;
};

export type PurchaseStore<E> = {
  readonly find: (
    tx: JazzTransaction,
    customerId: string,
    requestKey: string,
  ) => Effect.Effect<readonly (PurchaseRow & { readonly requestedPlanId: string })[], E>;
  readonly list: (
    tx: JazzTransaction,
    customerId: string,
    excludedOperationId: string | undefined,
  ) => Effect.Effect<
    readonly (PurchaseRow & {
      readonly hasUnresolvedRequests: boolean;
    })[],
    E
  >;
  readonly readSource: (
    tx: JazzTransaction,
    customerId: string,
    source: PurchaseAssignmentFacts,
    reentryOperationId: string | undefined,
  ) => Effect.Effect<PurchaseSourceFacts, E>;
};

export type PurchaseRow = Pick<
  PurchaseOperationFacts,
  | "id"
  | "customerId"
  | "requestKey"
  | "planVersionId"
  | "sourceAssignmentId"
  | "outcome"
  | "resultAssignmentId"
  | "admittedAt"
  | "replacementTiming"
> & { readonly terminalReason: string | null };

export type PurchaseCoreTables = Pick<CustomerTables, "synza_customers" | "synza_products"> &
  SubscriptionTables & {
    readonly synza_products: CustomerTables["synza_products"] & {
      where(filter: { id: { in: string[] } }): QueryBuilder<PurchaseVersion>;
    };
    readonly synza_subscriptions: SubscriptionTables["synza_subscriptions"] & {
      where(filter: {
        id: { in: string[] };
      }): ReturnType<SubscriptionTables["synza_subscriptions"]["where"]>;
    };
    readonly synza_purchases: TableProxy<
      PurchaseRow,
      Omit<
        PurchaseRow,
        "id" | "terminalReason" | "sourceAssignmentId" | "resultAssignmentId" | "replacementTiming"
      > & {
        readonly sourceAssignmentId?: string | null;
        readonly resultAssignmentId?: string | null;
        readonly terminalReason?: string | null;
        readonly replacementTiming?: "immediate" | "periodEnd" | null;
      }
    > & {
      where(
        filter:
          | { id: string | { in: string[] } }
          | { resultAssignmentId: string | { in: string[] } }
          | { customerId: string }
          | {
              customerId: string;
              requestKey: string;
            },
      ): QueryBuilder<PurchaseRow>;
    };
  };
