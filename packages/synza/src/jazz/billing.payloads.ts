import * as Schema from "effect/Schema";

const Uuid = Schema.String.check(Schema.isUUID());

// @lat: [[schema#Representation status]]
/** Accepted access intervals preserve gaps; an open end is explicitly null. */
export const CoverageIntervalSchema = Schema.Struct({
  startsAt: Schema.String,
  endsAt: Schema.NullOr(Schema.String),
});
export type CoverageInterval = typeof CoverageIntervalSchema.Type;
export const AcceptedCoverageSchema = Schema.Array(CoverageIntervalSchema);

/** Original renewal boundary and its prior base accounting. */
export const BoundaryEventSchema = Schema.Struct({
  type: Schema.Literal("boundary"),
  // eventId groups the boundary and its allocation effects; it is not unique per entry.
  eventId: Uuid,
  /** Logical renewal boundary, not maintenance execution time. */
  boundaryAt: Schema.String,
  periodId: Uuid,
  periodOrdinal: Schema.String,
  productFeatureId: Uuid,
  /** Accepted Customer business order, not array insertion order. */
  decisionSequence: Schema.String,
  previousLimit: Schema.String,
  previousBaseConsumed: Schema.String,
});

/** Exact effects on one allocation at a boundary or correction. */
export const AllocationEventSchema = Schema.Struct({
  type: Schema.Literal("allocation"),
  eventId: Uuid,
  allocationId: Uuid,
  originalBoundaryAt: Schema.String,
  before: Schema.String,
  discardedByReplace: Schema.String,
  allocated: Schema.String,
});

/** Append a correction; never rewrite original boundary effects or deductions. */
export const CorrectionEventSchema = Schema.Struct({
  type: Schema.Literal("correction"),
  eventId: Uuid,
  boundaryAt: Schema.String,
  correctsEventId: Uuid,
  replacementAssignmentId: Uuid,
  decisionSequence: Schema.String,
});

export const AccountingEventSchema = Schema.Union([
  BoundaryEventSchema,
  AllocationEventSchema,
  CorrectionEventSchema,
]);
export type AccountingEvent = typeof AccountingEventSchema.Type;
export const AccountingEventsSchema = Schema.Array(AccountingEventSchema);

/** Historical attribution is retained even after the source's current balance changes. */
export const DeductionSchema = Schema.Struct({
  entitlementId: Uuid,
  periodId: Uuid,
  /** Stable allocation identity; Continue must not replace it. */
  allocationId: Uuid,
  quantity: Schema.String,
});
export type Deduction = typeof DeductionSchema.Type;
export const DeductionsSchema = Schema.Array(DeductionSchema);
