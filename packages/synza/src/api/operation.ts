/* Decode server input once, outside the operation's transaction and retry boundaries. */
import { Effect, Schema } from "effect";

import { failure } from "./failure.ts";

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

export function decode<A>(schema: Schema.Decoder<A>) {
  const read = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (input: unknown) =>
    read(input).pipe(Effect.mapError((cause) => failure("INVALID_INPUT", cause)));
}
