import { SynzaError } from "#error/synzaError.ts";

// @lat: [[subscriptions#Scheduled activation]]
// Occupancy is separate from verified coverage. Expiry does not release a Plan,
// and retiring a future target must release it before its effective instant.
/** Throws SynzaError on invalid stored evidence; Effect callers must use Effect.try. */
export function assignmentStateAt(
  assignment: {
    readonly effectiveAt: Date | null;
    readonly endedAt: Date | null;
  },
  now: Date,
): "current" | "future" | "ended" {
  const { effectiveAt, endedAt } = assignment;
  const invalid = () =>
    new SynzaError({
      code: "INTERNAL_ERROR",
      message: "Stored assignment lifecycle is invalid.",
    });
  try {
    if (
      ![now, effectiveAt, endedAt].every((date) => date === null || Number.isFinite(date.getTime()))
    )
      throw invalid();
  } catch {
    throw invalid();
  }
  if (effectiveAt === null) return endedAt === null ? "future" : "ended";
  if (endedAt !== null && endedAt < effectiveAt) throw invalid();
  if (endedAt !== null && (endedAt <= effectiveAt || endedAt <= now)) return "ended";
  if (effectiveAt > now) return "future";
  return "current";
}
