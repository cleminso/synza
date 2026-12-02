import { DateTime, Effect, Equivalence, Predicate, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { selectReadyVersions, type PlanFields } from "#catalog/catalog.model.ts";
import { initialMeteredAllowance } from "#entitlement/entitlement.model.ts";
import { SynzaError } from "#error/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import { nextSequence } from "#jazz/quantity.ts";
import { acceptedAssignmentFields, assignmentStateAt } from "#subscription/assignment.model.ts";
import { hasLiveScheduledAssignment } from "#subscription/purchaseAdmission.service.ts";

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
  DefaultAssignmentInsert,
} from "./customer.ts";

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

const activateDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CustomerTables,
  customerRowId: string,
  sequence: bigint,
  now: Date,
  provider: CustomerProvider,
) {
  // @lat: [[customers#Free defaults]]
  // Both occupancy checks use retained exact versions, not the Plan's current Group.
  const versions = yield* tx.all(tables.synza_products);
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: customerRowId }),
  );
  // @lat: [[subscriptions#Scheduled activation]]
  // An accepted future replacement can mark its source ended before its cutoff.
  const occupiedAssignments = yield* Effect.try({
    try: () => assignments.filter((row) => assignmentStateAt(row, now) !== "ended"),
    catch: () =>
      new CustomerError({
        code: "INTERNAL_ERROR",
        message: "Stored assignment lifecycle is invalid.",
      }),
  });
  const purchases = yield* tx.all(tables.synza_purchases.where({ customerId: customerRowId }));
  const occupiedPurchases = yield* Effect.try({
    try: () =>
      purchases.filter(
        (row) => row.outcome === "unresolved" || hasLiveScheduledAssignment(row, assignments, now),
      ),
    catch: () =>
      new CustomerError({
        code: "OUTCOME_UNKNOWN",
        message: "Purchase occupancy evidence is incomplete.",
      }),
  });
  const occupied = [
    ...occupiedAssignments.map((row) => row.planVersionId),
    ...occupiedPurchases.map((row) => row.planVersionId),
    ...(yield* provider.occupiedPlanVersions(tx, customerRowId)),
  ];
  const defaults = selectFreeDefaults(versions, occupied);
  if (defaults instanceof CustomerError) return yield* defaults;
  const newAssignments: { readonly id: string; readonly planVersionId: string }[] = [];
  for (const version of defaults) {
    sequence = yield* Effect.try({
      try: () => nextSequence(sequence),
      catch: () =>
        new CustomerError({
          code: "INTERNAL_ERROR",
          message: "Customer billing sequence is outside the storage range.",
        }),
    });
    const assignment = yield* tx.insert(
      tables.synza_subscriptions,
      acceptedAssignmentFields({
        customerId: customerRowId,
        planVersionId: version.id,
        sourceAssignmentId: null,
        effectiveAt: now,
        activationSequence: sequence,
        coverageEndsAt: null,
      }) satisfies DefaultAssignmentInsert,
    );
    newAssignments.push({ id: assignment.id, planVersionId: version.id });
    const terms = yield* tx.all(tables.synza_product_features.where({ planVersionId: version.id }));
    for (const term of terms) {
      // @lat: [[allowances#Safety requirements]]
      // Only a newly accepted default gets fresh allocation identities and clocks.
      yield* tx.insert(tables.synza_entitlements, {
        customerId: customerRowId,
        subscriptionId: assignment.id,
        productFeatureId: term.id,
        featureId: term.featureId,
        ...(term.limit === null ? {} : initialMeteredAllowance(now, crypto.randomUUID())),
      });
    }
  }
  return { billingSequence: sequence, newAssignments };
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
        billingSequence: existing.billingSequence,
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
    const { billingSequence, newAssignments } = yield* activateDefaults(
      tx,
      tables,
      row.id,
      row.billingSequence,
      now,
      provider,
    );
    const profile = { ...row, ...patch };
    if (profile.metadata !== null && !isCustomerMetadata(profile.metadata)) {
      return yield* new CustomerError({
        code: "INTERNAL_ERROR",
        message: "Stored Customer metadata is invalid.",
      });
    }
    if ((existing && Object.keys(patch).length > 0) || billingSequence !== row.billingSequence) {
      yield* tx.update(tables.synza_customers, row.id, {
        ...patch,
        billingSequence,
      } satisfies Partial<CustomerInsert>);
    }
    return {
      skipped: false,
      rowId: row.id,
      billingSequence,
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
            row.billingSequence !== expected.billingSequence ||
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

// @lat: [[customers#Free defaults]]
function selectFreeDefaults<A extends PlanFields & { readonly id: string }>(
  versions: readonly A[],
  occupiedVersionIds: readonly string[],
): readonly A[] | CustomerError {
  const byVersion = new Map(versions.map((version) => [version.id, version]));
  const groups = new Set<string>();
  const plans = new Set<string>();
  for (const id of occupiedVersionIds) {
    const version = byVersion.get(id);
    if (version === undefined) {
      return new CustomerError({
        code: "INTERNAL_ERROR",
        message: "An occupied Plan version is missing.",
      });
    }
    plans.add(version.planId);
    if (version.groupId !== null) groups.add(version.groupId);
  }
  const defaults: A[] = [];
  for (const version of selectReadyVersions(versions)) {
    const { planId, groupId } = version;
    if (
      !version.isDefault ||
      version.amountMinor !== null ||
      groupId === null ||
      groups.has(groupId) ||
      plans.has(planId)
    )
      continue;
    groups.add(groupId);
    plans.add(planId);
    defaults.push(version);
  }
  return defaults;
}

const sameMetadata = Equivalence.Record(Equivalence.String);

function metadataMatches(actual: unknown, expected: CustomerProfile["metadata"]) {
  if (expected === undefined) return actual === null;
  return isCustomerMetadata(actual) && sameMetadata(expected, actual);
}
