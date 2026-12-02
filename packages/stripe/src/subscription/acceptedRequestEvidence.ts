import { Effect } from "effect";

import { SynzaError } from "synza/error";

import type { PurchaseOperation } from "./purchase.storage.ts";
import type { PurchaseRequest } from "./purchaseAction.model.ts";
import { clearPurchaseAction } from "./purchaseAction.model.ts";

export type OperationCorrelation = {
  readonly accountId: string | null;
  readonly livemode: boolean | null;
  readonly upgradeRequestId: string | null;
  readonly upgradeInvoiceId: string | null;
  readonly originalScheduleId: string | null;
  readonly scheduleCreateRequestId: string | null;
  readonly scheduleUpdateRequestId: string | null;
  readonly sourceCancellationRequestId: string | null;
};
const invalid = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Original operation correlation is incomplete or conflicting.",
  });
export function assertOperationCorrelation(
  operation: OperationCorrelation & { readonly sourceSubscriptionId: string | null },
  request?: PurchaseRequest,
) {
  if (
    (operation.accountId !== null && !operation.accountId) ||
    (operation.accountId === null) !== (operation.livemode === null) ||
    (operation.upgradeRequestId === null) !== (operation.upgradeInvoiceId === null) ||
    ((operation.scheduleCreateRequestId !== null || operation.scheduleUpdateRequestId !== null) &&
      !operation.originalScheduleId) ||
    ((operation.upgradeRequestId ||
      operation.originalScheduleId ||
      operation.sourceCancellationRequestId ||
      request) &&
      !operation.accountId) ||
    ((operation.upgradeRequestId ||
      operation.originalScheduleId ||
      operation.sourceCancellationRequestId) &&
      !operation.sourceSubscriptionId)
  )
    throw invalid();
  if (!request) return;
  if (request.accountId !== operation.accountId || request.livemode !== operation.livemode)
    throw invalid();
  const result =
    request.step === "upgrade"
      ? [operation.upgradeRequestId, operation.upgradeInvoiceId]
      : request.step === "createSchedule"
        ? [operation.scheduleCreateRequestId, operation.originalScheduleId]
        : request.step === "updateSchedule"
          ? [operation.scheduleUpdateRequestId, operation.originalScheduleId]
          : request.step === "cancelAtPeriodEnd"
            ? [operation.sourceCancellationRequestId, operation.sourceSubscriptionId]
            : undefined;
  if (
    result &&
    ((result[0] !== null && result[0] !== request.requestId) ||
      (result[0] !== null && request.outcome !== "verifiedResult") ||
      (request.outcome === "verifiedResult" &&
        (!result[0] || !result[1] || request.observedResourceId !== result[1])))
  )
    throw invalid();
}
export const checkOperationCorrelation = (
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request?: PurchaseRequest,
) =>
  Effect.try({
    try: () => assertOperationCorrelation(operation, request),
    catch: invalid,
  });
export function prepareOperationScope(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  scope: { readonly accountId: string; readonly livemode: boolean },
) {
  assertOperationCorrelation(operation);
  if (
    operation.accountId !== null &&
    (operation.accountId !== scope.accountId || operation.livemode !== scope.livemode)
  )
    throw invalid();
  return { accountId: scope.accountId, livemode: scope.livemode };
}
export function verifiedPaidRequestCorrelation(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request: PurchaseRequest,
  observedResourceId: string,
): Partial<OperationCorrelation> {
  const scope = prepareOperationScope(operation, request);
  if (!request.accountId || !observedResourceId) throw invalid();
  let changes: Partial<OperationCorrelation> = {};
  switch (request.step) {
    case "upgrade":
      changes = { upgradeRequestId: request.requestId, upgradeInvoiceId: observedResourceId };
      break;
    case "cancelAtPeriodEnd":
      if (operation.sourceSubscriptionId !== observedResourceId) throw invalid();
      changes = { sourceCancellationRequestId: request.requestId };
      break;
    case "createSchedule":
      changes = {
        originalScheduleId: observedResourceId,
        scheduleCreateRequestId: request.requestId,
      };
      break;
    case "updateSchedule":
      changes = {
        originalScheduleId: observedResourceId,
        scheduleUpdateRequestId: request.requestId,
      };
      break;
  }
  for (const key of Object.keys(changes) as (keyof OperationCorrelation)[])
    if (operation[key] !== null && operation[key] !== changes[key]) throw invalid();
  return { ...scope, ...changes };
}

/** Acceptance may precede sender completion. Never clear a live sender slot. */
export function retireAcceptedAction(
  operation: Pick<
    PurchaseOperation,
    | keyof OperationCorrelation
    | "sourceSubscriptionId"
    | "pendingRequestId"
    | "pendingSenderFinishedAt"
    | "outcome"
  >,
) {
  assertOperationCorrelation(operation);
  return operation.pendingRequestId !== null &&
    operation.pendingSenderFinishedAt !== null &&
    (operation.outcome === "accepted" ||
      operation.outcome === "scheduled" ||
      operation.outcome === "terminalUnpaid")
    ? clearPurchaseAction
    : {};
}
