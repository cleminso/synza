import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { ResetInterval, ReplacementPolicy } from "../catalog/catalog.declarations.ts";
import type { CustomerTables } from "../customers/customer.ts";

type Recorded = { readonly recordedAt: Date; readonly updatedAt: Date };
type Table<
  Row extends { readonly id: string },
  Insert,
  Filter,
  Query = QueryBuilder<Row>,
> = TableProxy<Row, Insert> & { where(filter: Filter): Query };

export type Assignment = {
  readonly id: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly phase: "scheduled" | "assigned" | "ended";
  readonly effectiveAt: Date | null;
  readonly activationAcceptedAt: Date | null;
  readonly activationSequence: bigint | null;
  readonly endedAt: Date | null;
  readonly endSequence: bigint | null;
  readonly acceptedCoverage: unknown;
};
export type Inclusion = {
  readonly id: string;
  readonly planVersionId: string;
  readonly featureId: string;
  readonly limit: bigint | null;
  readonly resetInterval: ResetInterval | null;
  readonly replacementPolicy: ReplacementPolicy | null;
};
export type Entitlement = {
  readonly id: string;
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly productFeatureId: string;
  readonly featureId: string;
  readonly predecessorEntitlementId: string | null;
  readonly limit: bigint | null;
  readonly anchorAt: Date | null;
  readonly periodId: string | null;
  readonly periodOrdinal: bigint | null;
  readonly baseConsumed: bigint | null;
  readonly accountingEvents: unknown;
  readonly recordedAt: Date;
  readonly updatedAt: Date;
};
type OptionalEntitlementFields = Pick<
  Entitlement,
  | "predecessorEntitlementId"
  | "accountingEvents"
  | "anchorAt"
  | "periodId"
  | "periodOrdinal"
  | "baseConsumed"
  | "limit"
>;
export type Receipt = {
  readonly id: string;
  readonly customerId: string;
  readonly attemptId: string;
  readonly featureId: string;
  readonly amount: bigint;
  readonly decidedAt: Date;
  readonly decisionSequence: bigint;
  readonly success: boolean;
  readonly consumed: bigint;
  readonly deductions: unknown;
};
// Infer native relation metadata from the subscription query, not its include consumer.
type EntitlementQuery<SubscriptionQuery extends QueryBuilder<Assignment>> =
  QueryBuilder<Entitlement> & {
    include(relations: {
      readonly subscription: NoInfer<SubscriptionQuery>;
    }): QueryBuilder<Entitlement> & {
      requireIncludes(): QueryBuilder<Entitlement>;
    };
  };
type EntitlementTable<Query = QueryBuilder<Entitlement>> = Table<
  Entitlement,
  Omit<Entitlement, "id" | keyof OptionalEntitlementFields> & Partial<OptionalEntitlementFields>,
  | { customerId: string }
  | { customerId: string; featureId: string }
  | { subscriptionId: string }
  | { subscriptionId: string; featureId: string },
  Query
>;
// Native callers infer their query type; the default preserves legacy row-only builders.
export type AllowanceTables<
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
> = Pick<CustomerTables, "synza_customers"> & {
  readonly synza_features: Table<
    { readonly id: string; readonly featureId: string; readonly kind: "boolean" | "metered" },
    unknown,
    { featureId: string } | { id: string }
  >;
  readonly synza_subscriptions: Table<
    Assignment,
    unknown,
    | { customerId: string }
    | { id: string }
    | { phase: "assigned" }
    | { phase: "ended"; endedAt: { gt: Date } },
    SubscriptionQuery
  >;
  readonly synza_product_features: Table<
    Inclusion,
    unknown,
    { planVersionId: string } | { id: string }
  >;
  readonly synza_entitlements: EntitlementTable<EntitlementQuery<SubscriptionQuery>>;
  readonly synza_report_receipts: Table<
    Receipt,
    Omit<Receipt, "id"> & Recorded,
    { customerId: string; attemptId: string } | { customerId: string }
  >;
};

// Reconciliation does not use relational includes or reporting receipts.
export type AssignmentAllowanceTables = Pick<
  AllowanceTables,
  "synza_customers" | "synza_subscriptions" | "synza_product_features"
> & { readonly synza_entitlements: EntitlementTable };
