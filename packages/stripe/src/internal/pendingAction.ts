import { Schema } from "effect";
import { schema as s } from "jazz-tools";

/** One sender slot on its existing domain owner, never a request journal. */
export const pendingActionColumns = () => ({
  pendingRequestId: s.uuid().optional(),
  pendingOutcome: s.enum("unresolved", "verifiedResult", "confirmedFailure").optional(),
  pendingApiVersion: s.string().optional(),
  pendingRecipeVersion: s.int().optional(),
  pendingFirstAttemptAt: s.timestamp().optional(),
  pendingSenderFinishedAt: s.timestamp().optional(),
});

export type PendingActionColumns = {
  pendingRequestId: string | null;
  pendingOutcome: "unresolved" | "verifiedResult" | "confirmedFailure" | null;
  pendingApiVersion: string | null;
  pendingRecipeVersion: number | null;
  pendingFirstAttemptAt: Date | null;
  pendingSenderFinishedAt: Date | null;
};

export const clearPendingAction = {
  pendingRequestId: null,
  pendingOutcome: null,
  pendingApiVersion: null,
  pendingRecipeVersion: null,
  pendingFirstAttemptAt: null,
  pendingSenderFinishedAt: null,
} as const;

export const PendingActionSchema = Schema.Struct({
  requestId: Schema.String.check(Schema.isUUID()),
  outcome: Schema.Literals(["unresolved", "verifiedResult", "confirmedFailure"]),
  apiVersion: Schema.String,
  recipeVersion: Schema.Literal(1),
  firstAttemptAt: Schema.Date,
  senderFinishedAt: Schema.NullOr(Schema.Date),
});
export type PendingAction = typeof PendingActionSchema.Type;

export function readPendingAction(row: PendingActionColumns): PendingAction | undefined {
  if (row.pendingRequestId === null) {
    if (
      Object.keys(clearPendingAction).some((key) => row[key as keyof PendingActionColumns] !== null)
    )
      throw new Error("An empty sender slot has partial action evidence.");
    return;
  }
  return Schema.decodeUnknownSync(PendingActionSchema)({
    requestId: row.pendingRequestId,
    outcome: row.pendingOutcome,
    apiVersion: row.pendingApiVersion,
    recipeVersion: row.pendingRecipeVersion,
    firstAttemptAt: row.pendingFirstAttemptAt,
    senderFinishedAt: row.pendingSenderFinishedAt,
  });
}

export function pendingActionChanges(action: PendingAction): PendingActionColumns {
  return {
    pendingRequestId: action.requestId,
    pendingOutcome: action.outcome,
    pendingApiVersion: action.apiVersion,
    pendingRecipeVersion: action.recipeVersion,
    pendingFirstAttemptAt: action.firstAttemptAt,
    pendingSenderFinishedAt: action.senderFinishedAt,
  };
}
