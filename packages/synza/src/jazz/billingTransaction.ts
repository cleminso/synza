import { Effect, Predicate } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

export function billingTransaction<A, E>(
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
