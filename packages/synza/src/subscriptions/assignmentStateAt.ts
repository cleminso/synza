import { SynzaError } from "../error/synzaError.ts";
import { nonnegativeCounter } from "../jazz/quantity.ts";

// @lat: [[subscriptions#Scheduled activation]]
// Occupancy is separate from verified coverage. Expiry does not release a Plan,
// and retiring a future target must release it before its effective instant.
/** Throws SynzaError on invalid stored evidence; Effect callers must use Effect.try. */
export function assignmentStateAt(
  assignment: {
    readonly phase: "scheduled" | "assigned" | "ended";
    readonly effectiveAt: Date | null;
    readonly endedAt: Date | null;
    readonly activationAcceptedAt: Date | null;
    readonly activationSequence: bigint | null;
    readonly endSequence: bigint | null;
  },
  now: Date,
): "current" | "future" | "ended" {
  const { effectiveAt, endedAt, activationAcceptedAt, activationSequence, endSequence } =
    assignment;
  const invalid = () =>
    new SynzaError({
      code: "INTERNAL_ERROR",
      message: "Stored assignment lifecycle is invalid.",
    });
  try {
    if (
      ![now, effectiveAt, endedAt, activationAcceptedAt].every(
        (date) => date === null || Number.isFinite(date.getTime()),
      )
    )
      throw invalid();
    if (activationSequence !== null) nonnegativeCounter(activationSequence);
    if (endSequence !== null) nonnegativeCounter(endSequence);
  } catch {
    throw invalid();
  }
  const unactivated = activationAcceptedAt === null && activationSequence === null;
  if (assignment.phase === "scheduled") {
    if (effectiveAt !== null || endedAt !== null || endSequence !== null || !unactivated)
      throw invalid();
    return "future";
  }
  if (effectiveAt === null) {
    if (assignment.phase !== "ended" || endedAt === null || endSequence === null || !unactivated)
      throw invalid();
    return "ended";
  }
  if (
    activationAcceptedAt === null ||
    activationSequence === null ||
    (endedAt === null) !== (endSequence === null) ||
    (assignment.phase === "ended" && endedAt === null) ||
    (endedAt !== null && endedAt < effectiveAt)
  )
    throw invalid();
  if (endedAt !== null && (endedAt <= effectiveAt || endedAt <= now)) return "ended";
  if (effectiveAt > now) return "future";
  return "current";
}
