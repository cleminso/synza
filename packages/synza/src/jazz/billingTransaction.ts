import { Effect, Predicate } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

/**
 * Runs a serializable transaction and retries confirmed Jazz conflicts.
 * Read fresh facts on each attempt. Keep provider calls and host side
 * effects outside the callback because it can run multiple times.
 */
export function billingTransaction<A, E, R>(
  db: JazzDb,
  body: (tx: JazzTransaction) => Effect.Effect<A, E, R>,
) {
  return db.serializableTransaction(body).pipe(
    Effect.retry({
      times: 3,
      while: (error) =>
        typeof error === "object" &&
        Predicate.isTagged(error, "JazzWriteRejected") &&
        "code" in error &&
        (error.code === "serialization_conflict" || error.code === "transaction_conflict"),
    }),
  );
}
