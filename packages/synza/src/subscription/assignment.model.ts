import { SynzaError } from "../error/synzaError.ts";
import { nonnegativeCounter } from "../jazz/quantity.ts";

// @lat: [[subscriptions#Assignment identity]]
// Callers select occupancy, sequence, and coverage under their own acceptance
// rules. Construction does not make defaults and replacement equivalent policies.
export function acceptedAssignmentFields(options: {
  readonly customerId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly effectiveAt: Date;
  readonly activationAcceptedAt: Date;
  readonly activationSequence: bigint;
  readonly coverageEndsAt: Date | null;
}) {
  return {
    customerId: options.customerId,
    planVersionId: options.planVersionId,
    sourceAssignmentId: options.sourceAssignmentId,
    phase: "assigned" as const,
    effectiveAt: options.effectiveAt,
    activationAcceptedAt: options.activationAcceptedAt,
    activationSequence: options.activationSequence,
    acceptedCoverage: [
      {
        startsAt: options.effectiveAt.toISOString(),
        endsAt: options.coverageEndsAt?.toISOString() ?? null,
      },
    ],
    updatedAt: options.activationAcceptedAt,
  };
}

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
