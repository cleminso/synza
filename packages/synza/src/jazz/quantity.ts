import { Schema } from "effect";

// @lat: [[storage#Quantity bounds and verification]]
export const nonnegativeCounter = Schema.decodeSync(
  Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: (1n << 63n) - 1n })),
);

export function nextSequence(value: bigint): bigint {
  return nonnegativeCounter(nonnegativeCounter(value) + 1n);
}
