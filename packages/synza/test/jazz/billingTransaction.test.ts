import { expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";

it("preserves the service requirements of the transaction body", () => {
  const run = (db: JazzDb) => billingTransaction(db, () => Effect.scope);
  expectTypeOf<Effect.Services<ReturnType<typeof run>>>().toEqualTypeOf<Scope.Scope>();
});
