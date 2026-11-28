import { Effect, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { resolveReturnDestination } from "../billing/returnDestination.model.ts";
import { SynzaError } from "../error/synzaError.ts";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import {
  CustomerIdSchema,
  findCustomer,
  mapStorageError,
  type CustomerTables,
} from "./customer.ts";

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

// @lat: [[openCustomerPortal]]
// Trusted calls require an existing Customer; portal entry does not initialize defaults.
export const customerPortal = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: Pick<CustomerTables, "synza_customers">;
    readonly createSession: CreateCustomerPortalSession;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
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
  return yield* options.createSession(customerRowId, returnUrl);
});
