import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import type { Destinations } from "#api/destinations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { subscriptions } from "#subscription/start.ts";

import type { app } from "../jazz/memory.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
export const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "day" })],
});

const unexpectedPayment = () => Effect.die("Free Start attempted payment");
export function selectFreePlan(
  db: JazzDb,
  tables: typeof app,
  plans: readonly Plan[],
  currency: "usd",
  policy: Destinations,
  input: unknown,
) {
  return subscriptions<never, never, never, never, never>(
    db,
    tables,
    plans,
    currency,
    {
      mappings: () => Effect.succeed([]),
      prepare: unexpectedPayment,
      binding: unexpectedPayment,
      continueStart: unexpectedPayment,
    },
    policy,
  ).subscribe(input);
}
