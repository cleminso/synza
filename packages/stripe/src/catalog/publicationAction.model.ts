import {
  readPendingAction,
  clearPendingAction,
  type PendingActionColumns,
  type PendingAction,
} from "#internal/pendingAction.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";

export type PublicationActionColumns = PendingActionColumns & {
  pendingActionKind: "createProduct" | "updateProduct" | "createPrice" | null;
  pendingProductName: string | null;
  pendingResultId: string | null;
};
export type PublicationAction = PendingAction & {
  readonly kind: NonNullable<PublicationActionColumns["pendingActionKind"]>;
  readonly productName: string | null;
  readonly resultId: string | null;
};
export const clearPublicationAction = {
  ...clearPendingAction,
  pendingActionKind: null,
  pendingProductName: null,
  pendingResultId: null,
} as const;
export function readPublicationAction(
  row: PublicationActionColumns,
): PublicationAction | undefined {
  const base = readPendingAction(row);
  if (!base) {
    if (
      row.pendingActionKind !== null ||
      row.pendingProductName !== null ||
      row.pendingResultId !== null
    )
      throw new Error("An empty publication action has partial inputs.");
    return;
  }
  if (
    !row.pendingActionKind ||
    base.apiVersion !== stripeApiVersion ||
    (row.pendingActionKind !== "createPrice" && row.pendingProductName === null)
  )
    throw new Error("Publication action inputs are incomplete.");
  return {
    ...base,
    kind: row.pendingActionKind,
    productName: row.pendingProductName,
    resultId: row.pendingResultId,
  };
}
