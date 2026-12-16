/* Select a Free Plan, keeping or replacing the Customer's current Free assignment. */
import { Array, Data, DateTime, Effect, Option, Redacted, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { approveCheckout } from "#api/destinations.ts";
import type { Destinations } from "#api/destinations.ts";
import { decodePlansEffect } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { selectVersion } from "#catalog/selection.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { activateFree } from "./activation.ts";
import { occupiedPlans, selectionCustomer } from "./occupancy.ts";

// @lat: [[subscription#New subscriptions#Plan selection]]
export const selectFreePlan = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: Tables,
  declarations: readonly Plan[],
  currency: Currency,
  policy: Destinations,
  input: unknown,
) {
  const request = yield* decodeSelection(input).pipe(
    Effect.mapError((cause) => new InvalidFreeSelection({ cause: Redacted.make(cause) })),
  );
  yield* approveCheckout(policy, request);
  const { customerId, planId } = request;
  const plans = yield* decodePlansEffect(declarations);
  let bound = Option.none<string>();
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* selectionCustomer(tx, tables, customerId, bound);
      bound = Option.some(owner.id);
      yield* acceptFreeSelection(tx, tables, owner, plans, currency, planId);
    }),
  );
  return { status: "accepted", paymentUrl: null } as const;
});

// @lat: [[subscription#Select the current Plan]]
const acceptFreeSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customer: SynzaCustomer,
  plans: readonly Plan[],
  currency: Currency,
  planId: string,
) {
  const occupied = yield* occupiedPlans(tx, tables, customer.id);
  const existing = Array.findFirst(occupied, ({ version }) => version.planId === planId);
  const blocked = () => new FreeSelectionConflict({ customerId: customer.customerId, planId });
  if (Option.isSome(existing)) {
    const { subscription, version } = existing.value;
    if (subscription.phase !== "accepted" || version.prices !== null) return yield* blocked();
    if (occupied.some(({ subscription: other }) => other.sourceAssignmentId === subscription.id))
      return yield* blocked();
    return;
  }

  // @lat: [[catalog#Publish and update Plans#Purchase selection]]
  const target = Array.findFirst(plans, (plan) => plan.id === planId);
  if (Option.isNone(target) || target.value.prices)
    return yield* new UnavailableFreePlan({ planId });
  const plan = target.value;
  // @lat: [[subscription#Change a Plan]]
  const group = plan.group ? occupied.filter(({ version }) => version.groupId === plan.group) : [];
  const source = Array.head(group);
  if (group.length > 1) return yield* blocked();
  if (Option.isSome(source)) {
    const { subscription, version } = source.value;
    if (subscription.phase !== "accepted" || version.prices !== null) return yield* blocked();
  }
  const { offer } = yield* selectVersion(tx, tables, plan, currency, () => Effect.succeed(true));
  if (Option.isNone(offer)) return yield* new UnavailableFreePlan({ planId });
  const { planVersionId } = offer.value;
  const now = yield* DateTime.nowAsDate;
  const activation = Option.isSome(source)
    ? ({ _tag: "Replace", source: source.value.subscription } as const)
    : ({ _tag: "Start", customerId: customer.id } as const);
  yield* activateFree(tx, tables, activation, planVersionId, now);
});

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
const decodeSelection = Schema.decodeUnknownEffect(
  Schema.Struct({
    customerId: Schema.NonEmptyString,
    planId: Schema.NonEmptyString,
    forceCheckout: Schema.optional(Schema.Literal(false)),
    timing: Schema.optional(Schema.Literals(["immediate", "periodEnd"])),
    successUrl: Schema.optional(Schema.String),
    cancelUrl: Schema.optional(Schema.String),
  }),
  { onExcessProperty: "error" },
);

type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_plan_version"
  | "synza_plan_feature"
  | "synza_entitlement"
  | "synza_activity_log"
>;

class InvalidFreeSelection extends Data.TaggedError("InvalidFreeSelection")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
class UnavailableFreePlan extends Data.TaggedError("UnavailableFreePlan")<{ planId: string }> {}
class FreeSelectionConflict extends Data.TaggedError("FreeSelectionConflict")<{
  customerId: string;
  planId: string;
}> {}
