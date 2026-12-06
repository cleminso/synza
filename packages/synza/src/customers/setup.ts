import { DateTime, Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { JazzError } from "jazz-tools/effect";

import type { BillingReads } from "#billing/read.ts";
import { publicBillingError } from "#errors/public.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import {
  preparePurchase,
  resolvePurchaseAt,
  resolvePurchaseIntent,
} from "#subscriptions/occupancy.ts";
import type { PurchaseCoreTables } from "#subscriptions/purchases.ts";
import type { PurchaseIntegration } from "#subscriptions/selection.ts";
import type { PurchaseInput } from "#subscriptions/selection.ts";

import { ensureFreeDefaults } from "./defaults.ts";
import type { CustomerProvider } from "./integration.ts";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "./notify.ts";
import { prepareCustomerPortal, type CustomerPortalInput } from "./portal.ts";
import {
  CustomerError,
  findCustomer,
  customerProfile,
  mapStorageError,
  validateCustomerInput,
  customerProfilePatch,
  customerMetadataMatches,
} from "./profile.ts";
import type {
  CustomerInsert,
  CustomerProfile,
  CustomerTables,
  CustomerRow,
  UpsertCustomerInput,
} from "./profile.ts";

export { validateCustomerInput } from "./profile.ts";
export type { UpsertCustomerInput } from "./profile.ts";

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
  const { id } = input;
  const patch = customerProfilePatch(input);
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
    const row =
      existing ??
      (yield* tx.insert(tables.synza_customers, {
        customerId: id,
        ...patch,
      } satisfies CustomerInsert));
    const newAssignments = yield* ensureFreeDefaults(tx, tables, {
      customerRowId: row.id,
      customer: row,
      now,
      occupiedPlanVersions: (tx, customerRowId) => provider.occupiedPlanVersions(tx, customerRowId),
    });
    const profile = { ...row, ...patch };
    const publicProfile = yield* Effect.try({
      try: () => customerProfile(profile),
      catch: (error) =>
        error instanceof CustomerError
          ? error
          : new CustomerError({
              code: "INTERNAL_ERROR",
              message: "Stored Customer profile is invalid.",
            }),
    });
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
        ...publicProfile,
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
    Effect.catchIf(
      // Recovery needs native acceptance evidence, not a public code from a business failure.
      (error): error is JazzError =>
        error instanceof JazzError && error.operation === "serializableTransaction",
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
            !customerMetadataMatches(row.metadata, expected.customer.metadata)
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
    Effect.mapError((error): CustomerError | E =>
      error instanceof SynzaError ? error : mapStorageError(error),
    ),
  );
  return accepted;
});

export type CustomerSetupAction =
  | { readonly action: "subscribe"; readonly input: Omit<PurchaseInput, "customerId"> }
  | {
      readonly action: "customerPortal";
      readonly input: Pick<CustomerPortalInput, "returnUrl">;
    };

// @lat: [[setupCustomer#Execution flow]]
// Automatic setup first resolves retained intent. Trusted selection does not set up Customers.
export const setupHttpCustomer = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: CustomerTables & PurchaseCoreTables;
    readonly customerProvider: CustomerProvider;
    readonly purchaseIntegration: Pick<
      PurchaseIntegration<SynzaError>,
      "readSource" | "hasUnresolvedRequests"
    >;
    readonly on?: SubscriptionCallbacks | undefined;
    readonly reads: Pick<BillingReads, "subscriptions">;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
  identity: CustomerProfile & { readonly customerId: string },
  action: CustomerSetupAction,
) {
  const profile = {
    id: identity.customerId,
    email: identity.email,
    name: identity.name,
    metadata: identity.metadata,
  };
  const notify = (customerId: string) => notifySubscriptionChange(options, customerId);
  if (action.action === "customerPortal") {
    const input = yield* prepareCustomerPortal(options, {
      customerId: identity.customerId,
      returnUrl: action.input.returnUrl,
    });
    yield* upsertCustomerWithNotification(
      options.db,
      options.tables,
      profile,
      options.customerProvider,
      notify,
    ).pipe(Effect.mapError((error) => new SynzaError(error)));
    return {
      action: "customerPortal" as const,
      input,
    };
  }
  const prepared = yield* preparePurchase(options, {
    ...action.input,
    customerId: identity.customerId,
  }).pipe(Effect.mapError(publicBillingError));
  yield* upsertCustomerWithNotification(
    options.db,
    options.tables,
    profile,
    options.customerProvider,
    notify,
    (tx, existing) =>
      Effect.gen(function* () {
        const missingDestinations =
          prepared.request.successUrl === undefined || prepared.request.cancelUrl === undefined;
        // @lat: [[billingApi#Return destinations]]
        // Only a verified local Upgrade selection can omit navigation before setup writes.
        const intent =
          existing && missingDestinations
            ? yield* resolvePurchaseAt(
                tx,
                options.tables,
                prepared,
                options.purchaseIntegration,
                yield* DateTime.nowAsDate,
                existing,
              )
            : yield* resolvePurchaseIntent(tx, prepared, options.tables, existing);
        return intent.kind === "retained" && intent.operation.outcome !== "unresolved"
          ? ("skip" as const)
          : ("setup" as const);
      }).pipe(Effect.mapError(publicBillingError)),
  ).pipe(Effect.mapError(publicBillingError));
  return { action: "subscribe" as const, input: prepared };
});
