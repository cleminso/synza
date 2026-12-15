import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

export function beforeFirstCommit(db: JazzDb, compete: Effect.Effect<void, unknown>): JazzDb {
  let first = true;
  return {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const decision = yield* body(tx);
          if (first) {
            first = false;
            yield* Effect.orDie(compete);
          }
          return decision;
        }),
      ),
  };
}
