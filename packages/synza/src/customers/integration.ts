import type { Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import type { CustomerError } from "./profile.ts";

// The adapter reads its occupancy facts and checks/deletes its evidence in the
// same Jazz transaction as the related core decision. Remote calls stay outside.
export type CustomerProvider = {
  occupiedPlanVersions(
    tx: JazzTransaction,
    customerRowId: string,
  ): Effect.Effect<readonly string[], CustomerError>;
  synchronize(db: JazzDb, customerRowId: string): Effect.Effect<void, CustomerError>;
  prepareRemoval(
    db: JazzDb,
    customerRowId: string,
    removalId: string,
  ): Effect.Effect<(tx: JazzTransaction) => Effect.Effect<void, CustomerError>, CustomerError>;
};
