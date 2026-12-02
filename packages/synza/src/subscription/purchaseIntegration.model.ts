import type { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { PlanFields } from "#catalog/catalog.model.ts";
import type { CustomerTables, CustomerRow } from "#customer/customer.ts";

import type { SubscriptionTables } from "./assignment.storage.ts";
import type { PurchaseInput, SubscribeResult } from "./purchase.model.ts";

export type PurchaseIntent = Pick<PurchaseInput, "planId">;

export type PurchaseOperationFacts = {
  readonly id: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly requestKey: string | null;
  readonly requestedTransition: "selectPlan" | "resume";
  readonly requestedPlanId: string | null;
  readonly outcome:
    | "unresolved"
    | "scheduled"
    | "accepted"
    | "confirmedFailure"
    | "closedWithoutActivation";
  readonly sourceAssignmentId: string | null;
  readonly resultAssignmentId: string | null;
  readonly recordedAt: Date;
  readonly hasBoundSource: boolean;
  readonly localOnly: boolean;
};

export type PurchaseAssignmentFacts = {
  readonly id: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly phase: "assigned" | "scheduled" | "ended";
  readonly effectiveAt: Date | null;
  readonly endedAt: Date | null;
  readonly activationAcceptedAt: Date | null;
  readonly activationSequence: bigint | null;
  readonly endSequence: bigint | null;
};

export type PurchaseVersion = PlanFields & { id: string };
export type PurchaseSourceFacts = {
  readonly hasBinding: boolean;
  readonly futureIntent: "none" | "present" | "unknown";
  readonly futureIntentOwnerId?: string | undefined;
};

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
  readonly find: (
    tx: JazzTransaction,
    customerId: string,
    requestKey: string,
  ) => Effect.Effect<readonly PurchaseOperationFacts[], E>;
  readonly list: (
    tx: JazzTransaction,
    customerId: string,
    excludedOperationId: string | undefined,
  ) => Effect.Effect<
    readonly (PurchaseOperationFacts & {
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
  readonly insert: (
    tx: JazzTransaction,
    selection: PurchaseSelection,
    decision: PurchaseDecision,
  ) => Effect.Effect<PurchaseOperationFacts, E>;
  readonly recordOutcome: (
    tx: JazzTransaction,
    operationId: string,
    assignmentId: string,
    now: Date,
  ) => Effect.Effect<void, E>;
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

export type PurchaseStore<E> = Pick<PurchaseIntegration<E>, "find" | "list" | "readSource">;

export type PurchaseCoreTables = Pick<CustomerTables, "synza_customers" | "synza_products"> &
  SubscriptionTables;
