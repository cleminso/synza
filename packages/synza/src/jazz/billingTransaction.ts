/* Retry rejected conflicts and distinguish a lost authority verdict from a local failure. */
import { Data, Effect, Predicate, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

/** Reads shared by the database and a transaction. The caller chooses the consistency boundary. */
export type BillingReads = Pick<JazzDb, "all" | "one">;

export class AcceptanceUnknown extends Data.TaggedError("AcceptanceUnknown")<{
  cause: Redacted.Redacted<JazzError>;
  confirmationFailure?: Redacted.Redacted<unknown>;
}> {}

/**
 * Runs a serializable transaction and retries confirmed Jazz conflicts.
 * Read fresh facts on each attempt. Keep provider calls and host side
 * effects outside the callback because it can run multiple times.
 */
// @lat: [[storage#Jazz transaction acceptance]]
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
    Effect.mapError((error) =>
      error instanceof JazzError && error.operation === "serializableTransaction"
        ? new AcceptanceUnknown({ cause: Redacted.make(error) })
        : error,
    ),
  );
}
