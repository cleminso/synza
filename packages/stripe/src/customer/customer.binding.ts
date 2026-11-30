import { Effect } from "effect";

import { customerStorageError, type upsertCustomer } from "synza/customer";

import { decodeRequests, type StripeCustomerOptions } from "./customer.storage.ts";
import { deleteStripeOwnedRecords, removeStripeCustomer } from "./removeStripeCustomer.command.ts";
import { synchronizeCustomer } from "./syncStripeCustomer.command.ts";

/** Bind the existing Jazz authority and Stripe account for the Customer commands. */
export function stripeCustomerProvider(
  options: Omit<StripeCustomerOptions, "db">,
): Parameters<typeof upsertCustomer>[3] {
  const { tables } = options;
  return {
    occupiedPlanVersions: Effect.fnUntraced(function* (tx, customerId) {
      const rows = yield* tx
        .all(tables.synza_stripe_subscription.where({ customerId }))
        .pipe(Effect.mapError(customerStorageError));
      const versions: string[] = [];
      for (const row of rows) {
        const requests = yield* decodeRequests(row.retainedRequests);
        if (
          row.outcome === "unresolved" ||
          row.outcome === "scheduled" ||
          requests.some((request) => request.outcome === "unresolved")
        )
          versions.push(row.planVersionId);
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
