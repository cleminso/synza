/* Capture a recurring selection before provider work and authorize one payment preparation. */
import { Array, Data, Effect, Option, Redacted, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { decodePlansEffect, isPriceList } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { selectOffer } from "#catalog/selection.ts";
import type { AcceptedMappings } from "#catalog/selection.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { occupiedPlans } from "./activation.ts";

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const preparePaidStart = Effect.fnUntraced(function* <
  Permission,
  LookupError,
  RouteError,
  BindError,
>(
  db: JazzDb,
  tables: Tables,
  declarations: readonly Plan[],
  currency: Currency,
  provider: Provider<Permission, LookupError, RouteError, BindError>,
  policy: Destinations,
  input: unknown,
) {
  const request = yield* decode(input).pipe(
    Effect.mapError((cause) => new InvalidPaidStart({ cause: Redacted.make(cause) })),
  );
  const destinations = yield* approveCheckout(policy, request);
  const plans = yield* decodePlansEffect(declarations);
  const { customerId, planId, forceCheckout = false } = request;
  let bound = Option.none<string>();
  let attemptedId: string | undefined;
  const selection = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attemptedId = undefined;
      const owner = yield* tx.one(tables.synza_customer.where({ customerId }));
      if (Option.isSome(bound) && (Option.isNone(owner) || owner.value.id !== bound.value))
        return yield* new ChangedCustomer({ customerId });
      if (Option.isNone(owner)) return yield* new MissingCustomer({ customerId });
      const nativeId = owner.value.id;
      bound = Option.some(nativeId);
      const occupied = yield* occupiedPlans(tx, tables, nativeId);
      const existing = Array.findFirst(occupied, ({ version }) => version.planId === planId);
      if (Option.isSome(existing)) {
        const { subscription, version } = existing.value;
        if (
          subscription.phase !== "pending" ||
          subscription.timing !== "immediate" ||
          !version.priceCurrency ||
          !isPriceList(version.prices)
        )
          return yield* new PaidStartConflict({ planId });
        const cycle = yield* selectCycle(version.prices, request);
        if (
          subscription.billingInterval !== cycle.interval ||
          subscription.billingIntervalCount !== cycle.intervalCount
        )
          return yield* new PaidStartConflict({ planId });
        yield* verifySource(occupied, existing.value, version.priceCurrency);
        attemptedId = subscription.id;
        const route = yield* provider.binding(tx, nativeId, subscription.id);
        if (Option.isSome(route))
          return { _tag: "Continue", subscriptionId: subscription.id, route: route.value } as const;
        if (forceCheckout && Option.isNone(destinations))
          return yield* new MissingCheckoutDestinations();
        return {
          _tag: "Prepare",
          customer: owner.value,
          subscription,
          currency: version.priceCurrency,
          ...cycle,
        } as const;
      }
      if (forceCheckout && Option.isNone(destinations))
        return yield* new MissingCheckoutDestinations();
      const plan = Array.findFirst(plans, (item) => item.id === planId);
      if (Option.isNone(plan) || !plan.value.prices)
        return yield* new UnavailablePaidPlan({ planId });
      const cycle = yield* selectCycle(plan.value.prices, request);
      const source = yield* startSource(occupied, planId, plan.value.group ?? null, currency);
      const selected = yield* selectOffer(tx, tables, plans, currency, planId, provider.mappings);
      if (Option.isNone(selected)) return yield* new UnavailablePaidPlan({ planId });
      const subscription = yield* tx.insert(tables.synza_subscription, {
        customerId: nativeId,
        planVersionId: selected.value.planVersionId,
        sourceAssignmentId: Option.getOrNull(source),
        phase: "pending",
        timing: "immediate",
        billingInterval: cycle.interval,
        billingIntervalCount: cycle.intervalCount,
      });
      attemptedId = subscription.id;
      return {
        _tag: "Prepare",
        customer: owner.value,
        subscription,
        currency,
        ...cycle,
      } as const;
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown
        ? new PaidStartAcceptanceUnknown({
            stage: "selection",
            subscriptionId: attemptedId,
            cause: error.cause,
          })
        : error,
    ),
  );
  if (selection._tag === "Continue") return selection;
  const { customer, subscription, interval, intervalCount } = selection;
  const subscriptionId = subscription.id;
  const preparation = yield* provider.prepare(
    customer,
    selection.currency,
    forceCheckout,
    destinations,
  );
  const bind = yield* Effect.fromOption(preparation, () => new MissingCheckoutDestinations());
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* tx.one(tables.synza_customer.where({ customerId }));
      if (Option.isNone(current) || current.value.id !== customer.id)
        return yield* new ChangedCustomer({ customerId });
      const occupied = yield* occupiedPlans(tx, tables, customer.id);
      const pending = Array.findFirst(occupied, (row) => row.subscription.id === subscriptionId);
      if (Option.isNone(pending)) return yield* new PaidStartConflict({ planId });
      const target = pending.value.subscription;
      if (
        target.phase !== "pending" ||
        target.timing !== "immediate" ||
        target.planVersionId !== subscription.planVersionId ||
        target.sourceAssignmentId !== subscription.sourceAssignmentId ||
        target.billingInterval !== interval ||
        target.billingIntervalCount !== intervalCount
      )
        return yield* new PaidStartConflict({ planId });
      yield* verifySource(occupied, pending.value, selection.currency);
      const route = yield* provider.binding(tx, customer.id, subscriptionId);
      if (Option.isSome(route))
        return { _tag: "Continue", subscriptionId, route: route.value } as const;
      return yield* bind(tx, {
        subscriptionId,
        planVersionId: target.planVersionId,
        interval,
        intervalCount,
      });
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown
        ? new PaidStartAcceptanceUnknown({ stage: "binding", subscriptionId, cause: error.cause })
        : error,
    ),
  );
});

// @lat: [[subscription#New subscriptions#Plan selection]]
const startSource = Effect.fnUntraced(function* (
  occupied: Occupied,
  planId: string,
  group: string | null,
  currency: Currency,
) {
  let sourceId = Option.none<string>();
  for (const { subscription, version } of occupied) {
    if (
      subscription.phase !== "pending" &&
      version.priceCurrency &&
      version.priceCurrency !== currency
    )
      return yield* new PaidStartConflict({ planId });
    if (version.planId === planId) return yield* new PaidStartConflict({ planId });
    if (group === null || version.groupId !== group) continue;
    if (Option.isSome(sourceId) || subscription.phase !== "accepted" || version.prices !== null)
      return yield* new PaidStartConflict({ planId });
    sourceId = Option.some(subscription.id);
  }
  return sourceId;
});

type Occupied = Effect.Success<ReturnType<typeof occupiedPlans>>;
const verifySource = Effect.fnUntraced(function* (
  occupied: Occupied,
  { subscription, version }: Occupied[number],
  currency: Currency,
) {
  const others = occupied.filter((row) => row.subscription.id !== subscription.id);
  const source = yield* startSource(others, version.planId, version.groupId, currency);
  if (Option.getOrNull(source) !== subscription.sourceAssignmentId)
    return yield* new PaidStartConflict({ planId: version.planId });
});

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
const selectCycle = Effect.fnUntraced(function* (
  prices: NonNullable<Plan["prices"]>,
  request: typeof Command.Type,
) {
  const interval = request.interval ?? (prices.length === 1 ? prices[0].interval : undefined);
  const intervalCount = request.intervalCount ?? 1;
  if (
    !interval ||
    interval === "once" ||
    !prices.some((price) => price.interval === interval && price.intervalCount === intervalCount)
  )
    return yield* new InvalidBillingCycle({ planId: request.planId });
  return { interval, intervalCount };
});

const Command = Schema.Struct({
  customerId: Schema.NonEmptyString,
  planId: Schema.NonEmptyString,
  interval: Schema.optional(Schema.Literals(["month", "year"])),
  intervalCount: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  timing: Schema.optional(Schema.Literals(["immediate", "periodEnd"])),
  forceCheckout: Schema.optional(Schema.Boolean),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
});
const decode = Schema.decodeUnknownEffect(Command, { onExcessProperty: "error" });
type Tables = Pick<
  typeof app,
  "synza_customer" | "synza_subscription" | "synza_plan_version" | "synza_plan_feature"
>;
interface Provider<P, L, R, B> {
  readonly mappings: AcceptedMappings;
  readonly binding: (
    tx: JazzTransaction,
    customerId: string,
    subscriptionId: string,
  ) => Effect.Effect<Option.Option<"direct" | "checkout">, L>;
  readonly prepare: (
    customer: SynzaCustomer,
    currency: Currency,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) => Effect.Effect<
    Option.Option<
      (
        tx: JazzTransaction,
        target: {
          readonly subscriptionId: string;
          readonly planVersionId: string;
          readonly interval: "month" | "year";
          readonly intervalCount: number;
        },
      ) => Effect.Effect<P, B>
    >,
    R
  >;
}
class InvalidPaidStart extends Data.TaggedError("InvalidPaidStart")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
class MissingCustomer extends Data.TaggedError("MissingCustomer")<{ customerId: string }> {}
class ChangedCustomer extends Data.TaggedError("ChangedCustomer")<{ customerId: string }> {}
class InvalidBillingCycle extends Data.TaggedError("InvalidBillingCycle")<{ planId: string }> {}
class PaidStartConflict extends Data.TaggedError("PaidStartConflict")<{ planId: string }> {}
class UnavailablePaidPlan extends Data.TaggedError("UnavailablePaidPlan")<{ planId: string }> {}
class MissingCheckoutDestinations extends Data.TaggedError("MissingCheckoutDestinations") {}
class PaidStartAcceptanceUnknown extends Data.TaggedError("PaidStartAcceptanceUnknown")<{
  stage: "selection" | "binding";
  subscriptionId: string | undefined;
  cause: AcceptanceUnknown["cause"];
}> {}
