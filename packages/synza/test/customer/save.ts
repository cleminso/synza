import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import type { Plan } from "synza/catalog";

import { acceptCustomer, decodeUpsert } from "#customer/save.ts";
import type {
  app,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

export const saveCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: typeof app,
  plans: readonly Plan[],
  currency: Currency,
  input: unknown,
) {
  const { upsertProviderCustomer, ...profile } = yield* decodeUpsert(input);
  if (upsertProviderCustomer) return yield* Effect.die("Use upsertCustomer for provider sync");
  return yield* acceptCustomer(db, tables, plans, currency, profile);
});
