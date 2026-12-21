/* Decode server input once, outside the operation's transaction and retry boundaries. */
import { Effect } from "effect";

// @lat: [[billingApi#Execution surfaces]]
export function defineOperation<Args extends unknown[], Input, Invalid>(
  decode: (...args: Args) => Effect.Effect<Input, Invalid>,
) {
  return function <Resources, Result, Failure>(
    execute: (ctx: Resources, input: Input) => Effect.Effect<Result, Failure>,
  ) {
    return (ctx: Resources, ...args: Args): Effect.Effect<Result, Invalid | Failure> =>
      Effect.suspend(() => Effect.flatMap(decode(...args), (input) => execute(ctx, input)));
  };
}
