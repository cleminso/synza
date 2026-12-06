import { Data, Effect, Equivalence, Predicate, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CatalogTables } from "#catalog/versions.ts";
import { billingStorageErrorCode } from "#errors/storage.ts";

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

export type UpsertCustomerInput = CustomerProfile & {
  readonly id: string;
  readonly upsertProviderCustomer?: boolean | undefined;
};

const isCustomerProfile = Schema.is(
  Schema.Struct({
    email: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
);
const isProviderSyncOption = Schema.is(Schema.optional(Schema.Boolean));

export function validateCustomerInput(input: UpsertCustomerInput): UpsertCustomerInput {
  if (!Predicate.isObjectOrArray(input)) {
    throw new CustomerError({ code: "INVALID_INPUT", message: "Invalid Customer input." });
  }
  const { id, email, name, metadata, upsertProviderCustomer } = input;
  validateCustomerId(id);
  if (
    !isCustomerProfile({ email, name }) ||
    (metadata !== undefined && !isCustomerMetadata(metadata)) ||
    !isProviderSyncOption(upsertProviderCustomer)
  ) {
    throw new CustomerError({
      code: "INVALID_INPUT",
      message: "Invalid Customer profile or options.",
    });
  }
  return {
    id,
    email,
    name,
    metadata: metadata === undefined ? undefined : { ...metadata },
    upsertProviderCustomer,
  };
}

// @lat: [[customers#Setup and profile]]
// Omission preserves; empty text clears; metadata replaces rather than merges.
export function customerProfilePatch(profile: CustomerProfile) {
  return {
    ...(profile.email === undefined ? {} : { email: profile.email === "" ? null : profile.email }),
    ...(profile.name === undefined ? {} : { name: profile.name === "" ? null : profile.name }),
    ...(profile.metadata === undefined ? {} : { metadata: profile.metadata }),
  };
}

const sameMetadata = Equivalence.Record(Equivalence.String);

export function customerMetadataMatches(actual: unknown, expected: CustomerProfile["metadata"]) {
  if (expected === undefined) return actual === null;
  return isCustomerMetadata(actual) && sameMetadata(expected, actual);
}

type Cell = { readonly id: string };
export type CustomerInsert = {
  readonly customerId: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly metadata?: Readonly<Record<string, string>> | null;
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
  readonly removalId: string | null;
};

export function customerProfile(customer: CustomerRow): CustomerProfile {
  if (customer.metadata !== null && !isCustomerMetadata(customer.metadata)) {
    throw new CustomerError({
      code: "INTERNAL_ERROR",
      message: "Stored Customer metadata is invalid.",
    });
  }
  return {
    ...(customer.name === null ? {} : { name: customer.name }),
    ...(customer.email === null ? {} : { email: customer.email }),
    ...(customer.metadata === null ? {} : { metadata: customer.metadata }),
  };
}
type CustomerTable = TableProxy<CustomerRow, StoredCustomerInsert> &
  QueryBuilder<CustomerRow> & {
    where(filter: { customerId: string } | { id: string }): QueryBuilder<CustomerRow>;
  };
type OwnedTable<Row extends Cell, Init> = TableProxy<Row, Init> & {
  where(filter: { customerId: string }): QueryBuilder<Row>;
};
type Assignment = Cell & {
  readonly customerId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly acceptedFuturePurchaseId: string | null;
  readonly effectiveAt: Date | null;
  readonly endedAt: Date | null;
};
export type DefaultAssignmentInsert = {
  readonly customerId: string;
  readonly planVersionId: string;
  readonly effectiveAt: Date;
  readonly coverageStartsAt?: Date | null;
  readonly coverageEndsAt: Date | null;
};
// Generated handles carry storage insert types, not the narrower command payloads.
// Open JSON is validated on reads; command writes retain their own payload checks.
export type CustomerTables = Pick<CatalogTables, "synza_products" | "synza_product_features"> & {
  readonly synza_customers: CustomerTable;
  readonly synza_subscriptions: OwnedTable<
    Assignment,
    {
      customerId: string;
      planVersionId: string;
      acceptedFuturePurchaseId?: string | null;
      effectiveAt?: Date | null;
      coverageStartsAt?: Date | null;
      coverageEndsAt?: Date | null;
    }
  >;
  readonly synza_entitlements: OwnedTable<
    Cell,
    {
      customerId: string;
      subscriptionId: string;
      productFeatureId: string;
      featureId: string;
      anchorAt?: Date | null;
      periodOrdinal?: bigint | null;
      baseConsumed?: bigint | null;
    }
  >;
  readonly synza_report_receipts: OwnedTable<Cell, unknown>;
  readonly synza_purchases: OwnedTable<
    Cell & {
      readonly planVersionId: string;
      readonly sourceAssignmentId: string | null;
      readonly resultAssignmentId: string | null;
      readonly outcome: "unresolved" | "scheduled" | "accepted" | "closedWithoutActivation";
    },
    unknown
  >;
};

export function customerStorageError(error: {
  readonly _tag: string;
  readonly operation?: string;
  readonly code?: string;
}) {
  const code = billingStorageErrorCode(error);
  return new CustomerError({
    code,
    message:
      code === "CONFLICT"
        ? "Customer state changed concurrently."
        : code === "INTERNAL_ERROR"
          ? "The billing store rejected the write."
          : code === "OUTCOME_UNKNOWN"
            ? "The billing store did not confirm the outcome."
            : "The billing store could not complete the operation.",
  });
}

// @lat: [[customers#Public Customer ID]]
// Unicode scalar values compare exactly; only controls and unpaired surrogates are excluded.
export const CustomerIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(/^(?!.*[\p{Cc}\p{Cs}])/su),
);
const isCustomerId = Schema.is(CustomerIdSchema);

export function validateCustomerId(id: string) {
  if (!isCustomerId(id)) {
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
