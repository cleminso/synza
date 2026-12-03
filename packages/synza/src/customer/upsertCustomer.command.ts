import { DateTime, Effect, Equivalence, Predicate, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "#error/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import {
  CustomerError,
  findCustomer,
  isCustomerMetadata,
  mapStorageError,
  validateCustomerId,
} from "./customer.ts";
import type {
  CustomerInsert,
  CustomerProfile,
  CustomerProvider,
  CustomerTables,
  CustomerRow,
} from "./customer.ts";
import { ensureFreeDefaults } from "./freeDefaults.storage.ts";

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

export const upsertCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CustomerTables,
  input: UpsertCustomerInput,
  provider: CustomerProvider,
) {
  return yield* upsertCustomerWithNotification(db, tables, input, provider, () => Effect.void);
});

// Internal configuration shares the public operation's acceptance and synchronization path.
export const upsertCustomerWithNotification = Effect.fnUntraced(function* <
  E extends SynzaError = never,
>(
  db: JazzDb,
  tables: CustomerTables,
  input: UpsertCustomerInput,
  provider: CustomerProvider,
  notifyCustomerUpdated: (customerId: string) => Effect.Effect<void>,
  beforeSetup?: (
    tx: JazzTransaction,
    existing: CustomerRow | undefined,
  ) => Effect.Effect<"setup" | "skip", E>,
) {
  const request = yield* Effect.try({
    try: () => validateCustomerInput(input),
    catch: (cause) =>
      cause instanceof CustomerError
        ? cause
        : new CustomerError({ code: "INVALID_INPUT", message: "Invalid Customer input." }),
  });
  // @lat: [[customers#Free defaults]]
  // Missing provider occupancy is not proof that a Group or Plan is unoccupied.
  if (provider === null || provider === undefined) {
    return yield* new CustomerError({
      code: "SERVICE_UNAVAILABLE",
      message: "The payment integration is unavailable.",
    });
  }
  const accepted = yield* acceptCustomerSetup(db, tables, request, provider, beforeSetup);
  // @lat: [[appEvents#Trigger scope]]
  // Notify accepted defaults even when later provider synchronization fails.
  if (accepted.newAssignments.length > 0) yield* notifyCustomerUpdated(accepted.customer.id);
  // @lat: [[setupCustomer#Failure boundaries]]
  // An unconfirmed local acceptance cannot authorize a provider request.
  if (!accepted.skipped && request.upsertProviderCustomer)
    yield* provider.synchronize(db, accepted.rowId);
  return accepted.customer;
});

const acceptCustomerSetup = Effect.fnUntraced(function* <E extends SynzaError = never>(
  db: JazzDb,
  tables: CustomerTables,
  input: UpsertCustomerInput,
  provider: CustomerProvider,
  beforeSetup?: (
    tx: JazzTransaction,
    existing: CustomerRow | undefined,
  ) => Effect.Effect<"setup" | "skip", E>,
) {
  const { id, email, name, metadata } = input;
  const setup = Effect.fnUntraced(function* (tx: JazzTransaction) {
    // @lat: [[storage#Customer setup acceptance]]
    // The empty exact-ID predicate participates in acceptance, as do the default occupancy reads.
    const existing = yield* findCustomer(tx, tables.synza_customers, id);
    // The caller can authorize read-only replay, not removal bypass for new setup.
    const decision = beforeSetup ? yield* beforeSetup(tx, existing) : "setup";
    if (decision === "skip" && existing) {
      const customer: CustomerProfile & { readonly id: string } = { id };
      return {
        skipped: true,
        rowId: existing.id,
        newAssignments: [],
        customer,
      };
    }
    if (existing && existing.removalId !== null) {
      return yield* new CustomerError({
        code: "CONFLICT",
        message: "Customer removal is in progress.",
      });
    }
    const now = yield* DateTime.nowAsDate;
    const patch = {
      ...(email === undefined ? {} : { email: email === "" ? null : email }),
      ...(name === undefined ? {} : { name: name === "" ? null : name }),
      ...(metadata === undefined ? {} : { metadata }),
    };
    const row =
      existing ??
      (yield* tx.insert(tables.synza_customers, {
        customerId: id,
        ...patch,
      } satisfies CustomerInsert));
    const newAssignments = yield* ensureFreeDefaults(tx, tables, {
      customerRowId: row.id,
      now,
      occupiedPlanVersions: (tx, customerRowId) => provider.occupiedPlanVersions(tx, customerRowId),
    });
    const profile = { ...row, ...patch };
    if (profile.metadata !== null && !isCustomerMetadata(profile.metadata)) {
      return yield* new CustomerError({
        code: "INTERNAL_ERROR",
        message: "Stored Customer metadata is invalid.",
      });
    }
    if (existing && Object.keys(patch).length > 0) {
      yield* tx.update(tables.synza_customers, row.id, {
        ...patch,
      } satisfies Partial<CustomerInsert>);
    }
    return {
      skipped: false,
      rowId: row.id,
      newAssignments,
      customer: {
        id,
        ...(profile.email === null ? {} : { email: profile.email }),
        ...(profile.name === null ? {} : { name: profile.name }),
        ...(profile.metadata === null ? {} : { metadata: profile.metadata }),
      },
    };
  });
  let attempted: Effect.Success<ReturnType<typeof setup>> | undefined;
  const accepted = yield* billingTransaction(db, (tx) =>
    setup(tx).pipe(
      Effect.tap((value) =>
        Effect.sync(() => {
          attempted = value;
        }),
      ),
    ),
  ).pipe(
    Effect.mapError((error): CustomerError | E =>
      error instanceof SynzaError ? error : mapStorageError(error),
    ),
    Effect.catchIf(
      (error) => error.code === "OUTCOME_UNKNOWN",
      (error) =>
        Effect.gen(function* () {
          const expected = attempted;
          if (!expected || expected.skipped) return yield* Effect.fail(error);
          const rows = yield* db
            .all(tables.synza_customers.where({ customerId: id }), { tier: "remote" })
            .pipe(Effect.mapError(() => error));
          const row = rows[0];
          // Do not replay the patch or dispatch a provider call on a pending local read.
          if (
            rows.length !== 1 ||
            row?.id !== expected.rowId ||
            row.customerId !== id ||
            row.removalId !== null ||
            row.email !== (expected.customer.email ?? null) ||
            row.name !== (expected.customer.name ?? null) ||
            !metadataMatches(row.metadata, expected.customer.metadata)
          )
            return yield* Effect.fail(error);
          // @lat: [[storage#Customer setup acceptance]]
          // Customer state alone cannot prove that this attempt's defaults were accepted.
          if (expected.newAssignments.length > 0) {
            const assignments = yield* db
              .all(tables.synza_subscriptions.where({ customerId: expected.rowId }), {
                tier: "remote",
              })
              .pipe(Effect.mapError(() => error));
            if (
              expected.newAssignments.some(
                (expectedAssignment) =>
                  !assignments.some(
                    (assignment) =>
                      assignment.id === expectedAssignment.id &&
                      assignment.customerId === expected.rowId &&
                      assignment.planVersionId === expectedAssignment.planVersionId,
                  ),
              )
            )
              return yield* Effect.fail(error);
          }
          return expected;
        }),
    ),
  );
  return accepted;
});

const sameMetadata = Equivalence.Record(Equivalence.String);

function metadataMatches(actual: unknown, expected: CustomerProfile["metadata"]) {
  if (expected === undefined) return actual === null;
  return isCustomerMetadata(actual) && sameMetadata(expected, actual);
}
