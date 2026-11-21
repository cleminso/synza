import { Effect, Predicate } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

// @lat: [[storage#Jazz transaction acceptance]]
// Retry only confirmed conflicts. An uncertain result does not justify repeating effects.
// Keep provider calls out of the callback: each retry reruns the database decision.
export function catalogTransaction<A, E>(
  db: JazzDb,
  body: (tx: JazzTransaction) => Effect.Effect<A, E>,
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
