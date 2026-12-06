import { Effect, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { resolveReturnDestination } from "#billing/returnDestinations.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import { CustomerIdSchema, findCustomer, mapStorageError, type CustomerTables } from "./profile.ts";

const InputSchema = Schema.Struct({
  customerId: CustomerIdSchema,
  returnUrl: Schema.String,
});
export type CustomerPortalInput = typeof InputSchema.Encoded;
export type CustomerPortalResult = { readonly url: string };
export type CreateCustomerPortalSession = (
  customerRowId: string,
  returnUrl: string,
) => Effect.Effect<CustomerPortalResult, SynzaError>;

const invalidInput = () =>
  new SynzaError({ code: "INVALID_INPUT", message: "Invalid Customer portal input." });

type PortalOptions = {
  readonly db: JazzDb;
  readonly tables: Pick<CustomerTables, "synza_customers">;
  readonly createSession: CreateCustomerPortalSession;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
};

// @lat: [[openCustomerPortal]]
// Trusted calls require an existing Customer; portal entry does not initialize defaults.
export const customerPortal = Effect.fnUntraced(function* (
  options: PortalOptions,
  suppliedInput: CustomerPortalInput,
) {
  return yield* openPreparedCustomerPortal(
    options,
    yield* prepareCustomerPortal(options, suppliedInput),
  );
});

// @lat: [[billingApi#Return destinations]]
// HTTP setup shares this validation before accepting any Customer changes.
export const prepareCustomerPortal = Effect.fnUntraced(function* (
  options: Pick<PortalOptions, "returnUrlBase" | "approvedReturnOrigins">,
  suppliedInput: CustomerPortalInput,
) {
  const snapshot = yield* Effect.try({ try: () => ({ ...suppliedInput }), catch: invalidInput });
  const input = yield* Schema.decodeEffect(InputSchema)(snapshot).pipe(
    Effect.mapError(invalidInput),
  );
  const returnUrl = yield* Effect.try({
    try: () =>
      resolveReturnDestination(
        input.returnUrl,
        options.returnUrlBase,
        options.approvedReturnOrigins,
      ),
    catch: (error) => (error instanceof SynzaError ? error : invalidInput()),
  });
  return { customerId: input.customerId, returnUrl };
});

export const openPreparedCustomerPortal = Effect.fnUntraced(function* (
  options: PortalOptions,
  input: CustomerPortalInput,
) {
  const customerRowId = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* findCustomer(tx, options.tables.synza_customers, input.customerId);
      if (!customer) {
        return yield* Effect.fail(
          new SynzaError({ code: "NOT_FOUND", message: "Customer was not found." }),
        );
      }
      if (customer.removalId !== null) {
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
        );
      }
      return customer.id;
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof SynzaError ? error : new SynzaError(mapStorageError(error)),
    ),
  );
  return yield* options.createSession(customerRowId, input.returnUrl);
});
