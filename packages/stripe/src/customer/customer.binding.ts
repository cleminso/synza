import { Effect } from "effect";

import { customerStorageError, type upsertCustomer } from "synza/customer";

import { readPurchaseSender, readPurchaseOperations } from "#subscription/purchase.storage.ts";

import { unknownOutcome, type StripeCustomerOptions } from "./customer.storage.ts";
import { deleteStripeOwnedRecords, removeStripeCustomer } from "./removeStripeCustomer.command.ts";
import { synchronizeCustomer } from "./syncStripeCustomer.command.ts";

/** Bind the existing Jazz authority and Stripe account for the Customer commands. */
export function stripeCustomerProvider(
  options: Omit<StripeCustomerOptions, "db">,
): Parameters<typeof upsertCustomer>[3] {
  const { tables } = options;
  return {
    occupiedPlanVersions: Effect.fnUntraced(function* (tx, customerId) {
      const rows = yield* readPurchaseOperations(tx, tables, { customerId }).pipe(
        Effect.mapError(() => unknownOutcome("Original purchase evidence is invalid.")),
      );
      const versions: string[] = [];
      for (const row of rows) {
        const action = yield* Effect.try({
          try: () => readPurchaseSender(row),
          catch: () => unknownOutcome("Original purchase action evidence is invalid."),
        });
        if (action !== undefined) versions.push(row.planVersionId);
      }
      return versions;
    }),
    synchronize: (db, id) => synchronizeCustomer({ ...options, db }, id),
    cleanUp: (db, id, removalId) => removeStripeCustomer({ ...options, db }, id, removalId),
    deleteOwnedRecords: (tx, id, removalId) =>
      deleteStripeOwnedRecords(tx, tables, id, removalId).pipe(
        Effect.mapError((error) =>
          error._tag === "CustomerError" ? error : customerStorageError(error),
        ),
      ),
  };
}
