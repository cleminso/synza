import { Data, Effect, Predicate } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type { CatalogTables } from "../catalog/retainCatalogVersions.command.ts";
import type { CoverageInterval } from "../jazz/billing.payloads.ts";

export class CustomerError extends Data.TaggedError("CustomerError")<{
  readonly code:
    | "INVALID_INPUT"
    | "NOT_FOUND"
    | "CONFLICT"
    | "OUTCOME_UNKNOWN"
    | "INTERNAL_ERROR"
    | "SERVICE_UNAVAILABLE";
  readonly message: string;
}> {}

export type CustomerProfile = {
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
};

type Cell = { readonly id: string };
type Recorded = { readonly recordedAt: Date; readonly updatedAt: Date };
export type CustomerInsert = Recorded & {
  readonly customerId: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly metadata?: Readonly<Record<string, string>> | null;
  readonly billingSequence?: bigint;
  readonly removalId?: string | null;
};
type StoredCustomerInsert = Omit<CustomerInsert, "metadata"> & {
  readonly metadata?: unknown;
};
export type CustomerRow = Cell & {
  readonly customerId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly metadata: unknown;
  readonly billingSequence: bigint;
  readonly removalId: string | null;
};
type CustomerTable = TableProxy<CustomerRow, StoredCustomerInsert> & {
  where(filter: { customerId: string } | { id: string }): QueryBuilder<CustomerRow>;
};
type OwnedTable<Row extends Cell, Init> = TableProxy<Row, Init> & {
  where(filter: { customerId: string }): QueryBuilder<Row>;
};
type Assignment = Cell & {
  readonly planVersionId: string;
  readonly phase: "scheduled" | "assigned" | "ended";
};
export type DefaultAssignmentInsert = Recorded & {
  readonly customerId: string;
  readonly planVersionId: string;
  readonly phase: "assigned";
  readonly activationAcceptedAt: Date;
  readonly effectiveAt: Date;
  readonly activationSequence: bigint;
  readonly acceptedCoverage: readonly CoverageInterval[];
};
// Generated handles carry storage insert types, not the narrower command payloads.
// Open JSON is validated on reads; command writes retain their own payload checks.
export type CustomerTables = Pick<CatalogTables, "synza_products" | "synza_product_features"> & {
  readonly synza_customers: CustomerTable;
  readonly synza_subscriptions: OwnedTable<
    Assignment,
    Recorded & {
      customerId: string;
      planVersionId: string;
      phase: Assignment["phase"];
      activationAcceptedAt?: Date | null;
      effectiveAt?: Date | null;
      activationSequence?: bigint | null;
      acceptedCoverage?: unknown;
    }
  >;
  readonly synza_entitlements: OwnedTable<
    Cell,
    Recorded & {
      customerId: string;
      subscriptionId: string;
      productFeatureId: string;
      featureId: string;
      limit?: bigint | null;
      anchorAt?: Date | null;
      periodId?: string | null;
      periodOrdinal?: bigint | null;
      baseConsumed?: bigint | null;
    }
  >;
  readonly synza_report_receipts: OwnedTable<Cell, unknown>;
};

// The adapter reads its occupancy facts and checks/deletes its evidence in the
// same Jazz transaction as the related core decision. Remote calls stay outside.
export type CustomerProvider = {
  occupiedPlanVersions(
    tx: JazzTransaction,
    customerRowId: string,
  ): Effect.Effect<readonly string[], CustomerError>;
  synchronize(db: JazzDb, customerRowId: string): Effect.Effect<void, CustomerError>;
  cleanUp(db: JazzDb, customerRowId: string, removalId: string): Effect.Effect<void, CustomerError>;
  deleteOwnedRecords(
    tx: JazzTransaction,
    customerRowId: string,
    removalId: string,
  ): Effect.Effect<void, CustomerError>;
};

export function customerStorageError(error: {
  readonly _tag: string;
  readonly operation?: string;
  readonly code?: string;
}) {
  if (error._tag === "JazzWriteRejected") {
    const conflict =
      error.code === "serialization_conflict" || error.code === "transaction_conflict";
    return new CustomerError({
      code: conflict ? "CONFLICT" : "INTERNAL_ERROR",
      message: conflict
        ? "Customer state changed concurrently."
        : "The billing store rejected the write.",
    });
  }
  return error.operation === "serializableTransaction"
    ? new CustomerError({
        code: "OUTCOME_UNKNOWN",
        message: "The billing store did not confirm the outcome.",
      })
    : new CustomerError({
        code: "SERVICE_UNAVAILABLE",
        message: "The billing store could not complete the operation.",
      });
}

export function validateCustomerId(id: string) {
  // @lat: [[customers#Public Customer ID]]
  // Unicode scalar values compare exactly; only controls and unpaired surrogates are excluded.
  if (typeof id !== "string" || id.length === 0 || /[\p{Cc}\p{Cs}]/u.test(id)) {
    throw new CustomerError({ code: "INVALID_INPUT", message: "Invalid Customer ID." });
  }
  return id;
}

export function isCustomerMetadata(value: unknown): value is Record<string, string> {
  if (!Predicate.isObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === "string" &&
        Object.prototype.propertyIsEnumerable.call(value, key) &&
        typeof value[key] === "string",
    )
  );
}

export const findCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  table: CustomerTable,
  customerId: string,
) {
  const rows = yield* tx.all(table.where({ customerId }));
  if (rows.length > 1) {
    return yield* new CustomerError({
      code: "INTERNAL_ERROR",
      message: "Multiple Customers have the same public Customer ID.",
    });
  }
  return rows[0];
});

export function mapStorageError(error: CustomerError | Parameters<typeof customerStorageError>[0]) {
  return error instanceof CustomerError ? error : customerStorageError(error);
}
