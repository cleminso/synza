import type { Effect, Scope } from "effect";

import type { createSynza } from "synza";
import type { CustomerError } from "synza/customer";
import type { upsertCustomer } from "synza/customer";
import type { createSynza as createEffectSynza, PlanFields, SynzaError } from "synza/effect";
import type {
  selectSubscription,
  resolveCapturedSelection,
  activatePaidAssignment,
} from "synza/subscription";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type IntegrationFailure = { readonly _tag: "IntegrationFailure"; readonly detail: string };
type Instance = Effect.Success<ReturnType<typeof createEffectSynza>>;
type SelectionFailure = Effect.Error<ReturnType<typeof selectSubscription<IntegrationFailure>>>;
type CapturedFailure = Effect.Error<
  ReturnType<typeof resolveCapturedSelection<IntegrationFailure>>
>;

// @lat: [[application#Compatibility and replacement]]
// Compiler-only contracts: instance services never escape to callers, while
// direct generic integration helpers retain their supplied failure channel.
export type PublicCompatibility = [
  Assert<Equal<Effect.Services<ReturnType<typeof createEffectSynza>>, Scope.Scope>>,
  Assert<Equal<Effect.Error<ReturnType<typeof createEffectSynza>>, SynzaError>>,
  Assert<Equal<Effect.Services<ReturnType<Instance["check"]>>, never>>,
  Assert<Equal<Effect.Services<ReturnType<Instance["report"]>>, never>>,
  Assert<Equal<Effect.Services<ReturnType<Instance["subscribe"]>>, never>>,
  Assert<Equal<Effect.Services<ReturnType<Instance["upsertCustomer"]>>, never>>,
  Assert<Equal<Effect.Services<ReturnType<Instance["getCustomer"]>>, never>>,
  Assert<Equal<Effect.Error<ReturnType<Instance["subscribe"]>>, SynzaError>>,
  Assert<Equal<Extract<SelectionFailure, IntegrationFailure>, IntegrationFailure>>,
  Assert<Equal<Extract<CapturedFailure, IntegrationFailure>, IntegrationFailure>>,
  Assert<Equal<Effect.Error<ReturnType<typeof upsertCustomer>>, CustomerError>>,
  Assert<Equal<Effect.Services<ReturnType<typeof activatePaidAssignment>>, never>>,
  Assert<Equal<PlanFields["amountMinor"], bigint | null>>,
  Assert<Equal<PlanFields["publishedAt"], Date | null>>,
  Assert<Equal<Awaited<ReturnType<typeof createSynza>>["close"], () => Promise<void>>>,
];
