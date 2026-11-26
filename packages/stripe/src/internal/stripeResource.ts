import { SynzaError } from "synza/effect";

export function resourceId(value: string | { readonly id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function requireEvidence(condition: unknown): asserts condition {
  if (!condition)
    throw new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Stripe did not establish qualifying subscription activation evidence.",
    });
}

export function amount(value: number | null | undefined): bigint {
  requireEvidence(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return BigInt(value);
}

export function signedAmount(value: number): bigint {
  requireEvidence(Number.isSafeInteger(value));
  return BigInt(value);
}

export function instant(seconds: number): string {
  requireEvidence(Number.isSafeInteger(seconds) && seconds >= 0);
  const date = new Date(seconds * 1000);
  requireEvidence(Number.isFinite(date.getTime()));
  return date.toISOString();
}

export async function completeList<T extends { readonly id: string }>(list: AsyncIterable<T>) {
  const result: T[] = [];
  const ids = new Set<string>();
  // Native SDK iteration follows every page. Duplicate evidence is not additional coverage.
  for await (const value of list) {
    requireEvidence(typeof value.id === "string" && value.id.length > 0 && !ids.has(value.id));
    ids.add(value.id);
    result.push(value);
  }
  return result;
}
