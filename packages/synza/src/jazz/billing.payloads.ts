import { Schema } from "effect";

// @lat: [[schema#Representation status]]
/** Accepted access intervals preserve gaps; an open end is explicitly null. */
export const CoverageIntervalSchema = Schema.Struct({
  startsAt: Schema.String,
  endsAt: Schema.NullOr(Schema.String),
});
export type CoverageInterval = typeof CoverageIntervalSchema.Type;
export const AcceptedCoverageSchema = Schema.Array(CoverageIntervalSchema);
