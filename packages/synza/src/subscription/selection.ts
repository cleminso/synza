/* Validate the requested billing cycle against the selected or retained Plan. */
import { Data, Effect, Result } from "effect";

import { isPriceList } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";

import { StartConflict } from "./occupancy.ts";
import type { Occupied } from "./occupancy.ts";

interface CycleRequest {
  readonly planId: string;
  readonly interval?: "month" | "year" | undefined;
  readonly intervalCount?: number | undefined;
  readonly forceCheckout?: boolean | undefined;
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
export function validateFree(request: CycleRequest) {
  return request.interval !== undefined ||
    request.intervalCount !== undefined ||
    request.forceCheckout
    ? Effect.fail(new InvalidFreeSelection({ planId: request.planId }))
    : Effect.void;
}

export function existingTerms({ subscription, version }: Occupied[number], request: CycleRequest) {
  return Result.gen(function* () {
    const { planId } = request;
    if (
      subscription.timing !== "immediate" ||
      !version.priceCurrency ||
      !isPriceList(version.prices)
    )
      return yield* Result.fail(new StartConflict({ planId }));
    const cycle = yield* selectCycle(version.prices, request);
    if (
      subscription.billingInterval !== cycle.interval ||
      subscription.billingIntervalCount !== cycle.intervalCount
    )
      return yield* Result.fail(new StartConflict({ planId }));
    return { currency: version.priceCurrency, ...cycle };
  });
}

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
export function selectCycle(prices: NonNullable<Plan["prices"]>, request: CycleRequest) {
  const interval = request.interval ?? (prices.length === 1 ? prices[0].interval : undefined);
  const intervalCount = request.intervalCount ?? 1;
  if (
    !interval ||
    interval === "once" ||
    !prices.some((price) => price.interval === interval && price.intervalCount === intervalCount)
  )
    return Result.fail(new InvalidBillingCycle({ planId: request.planId }));
  return Result.succeed({ interval, intervalCount });
}

class InvalidFreeSelection extends Data.TaggedError("InvalidFreeSelection")<{ planId: string }> {}
class InvalidBillingCycle extends Data.TaggedError("InvalidBillingCycle")<{ planId: string }> {}
